// Ricochet Tanks: the page. Screens, keyboard, sound, the two-laptop link and the main loop.
//   sim.js     rules, maze and physics (no DOM)
//   net.js     the two-laptop message format and validation
//   render.js  canvas drawing and effects
// Pairing comes from the shared library: see web/lib/qr-pair.md.

import { mountPairing } from '../lib/qr-pair.js';
import * as sim from './sim.js';
import { createGame, newMatch, step, queueFire, makeMaze, buildWalls, PHASE, STEP, TANK_TYPES, MAX_SHELLS } from './sim.js';
import {
    APP, maskToInput, inputMessage, parseInput, roundMessage, parseRound, snapshotMessage, parseSnapshot, interpolate,
    garageMessage, parseGarage, pickMessage, parsePick,
} from './net.js';
import { createRenderer } from './render.js';

const $ = (id) => document.getElementById(id);

const SNAPSHOT_MS = 15;          // host → guest positions, ~60 Hz
const INPUT_REPEAT_MS = 100;     // guest → host keys: on change, plus this heartbeat
const INTERP_MS = 35;            // the guest draws this far behind the host
const SILENT_MS = 1500;          // the other side counts as away after this long

// On the host and in one-keyboard mode this is the truth. A guest only uses maze, walls,
// round, scores and lastResult, all set by the host's 'round' message.
const game = createGame();
const renderer = createRenderer($('arena'));

let mode = null;                 // null | 'local' | 'host' | 'guest'
let pairing = null;              // the mountPairing component, while in two-laptop mode
let link = null;                 // the open PeerLink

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
};

const explode = (index, x, y) => { renderer.explode(index, x, y); sound.boom(); };

// What the simulation tells the page about.
const simEvents = {
    fired: () => sound.fire(),
    destroyed: explode,
    roundStarted: () => afterNewRound(),
};

function afterNewRound() {
    renderer.clearEffects();
    updateScoreboard();
    if (mode === 'host' && link?.isOpen) link.send(roundMessage(game));
}

// ————— Garage: picking tanks before a match —————
// One-keyboard: both players pick on this laptop. Host: owns the garage, and picks[1] and
// ready[1] come from the guest's 'pick' messages. Guest: picks[1] and ready[1] are its own,
// and the host's side (and whether the garage is open at all) come from 'garage' messages.
const garage = { open: false, picks: [0, 0], ready: [false, false] };
const myIndex = () => (mode === 'guest' ? 1 : 0);
const canPick = (i) => mode === 'local' || i === myIndex();

function openGarage() {
    garage.open = true;
    garage.ready = [false, false];
    if (mode === 'host' && link?.isOpen) link.send(garageMessage(garage.picks, garage.ready));
    updateGarageView();
}

function choose(i, k) {
    if (!garage.open || !canPick(i) || !sim.isTankType(k)) return;
    garage.picks[i] = k;
    garage.ready[i] = false;           // changing your mind takes back "ready"
    garageChanged();
}
const cycle = (i, delta) => choose(i, (garage.picks[i] + delta + TANK_TYPES.length) % TANK_TYPES.length);

function toggleReady(i) {
    if (!garage.open || !canPick(i)) return;
    garage.ready[i] = !garage.ready[i];
    garageChanged();
}

// After any change: tell the other laptop, and start once both players are ready.
function garageChanged() {
    if (link?.isOpen) {
        if (mode === 'guest') link.send(pickMessage(garage.picks[1], garage.ready[1]));
        if (mode === 'host') link.send(garageMessage(garage.picks, garage.ready));
    }
    if (mode !== 'guest' && garage.ready.every(Boolean)) startMatch();
    else renderGarage();
}

function startMatch() {
    garage.open = false;
    garage.ready = [false, false];
    newMatch(game, garage.picks);
    afterNewRound();                   // the host's 'round' tells the guest the match is on
    updateGarageView();
}

// The picker columns, built once: a button per tank type with a preview and its stats.
const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
};
const fastest = Math.max(...TANK_TYPES.map(t => t.speed));
const garageCols = [0, 1].map((i) => {
    const col = $(`garage-${i}`);
    const head = el('div', 'garage-head');
    const swatch = el('span', 'swatch');
    swatch.style.background = i === 0 ? 'var(--copper)' : 'var(--guest)';
    const title = el('h2');
    const state = el('span', 'garage-state');
    head.append(swatch, title, state);
    const list = el('div', 'tank-options');
    list.setAttribute('role', 'group');
    const previews = [];
    const options = TANK_TYPES.map((type, k) => {
        const button = el('button', 'tank-option');
        button.type = 'button';
        button.dataset.tank = k;
        const preview = el('canvas');
        previews.push(preview);
        const stats = el('span', 'stats');
        const speedRow = el('span', 'row', 'speed');
        const meter = el('span', 'meter');
        const fill = el('i');
        fill.style.width = `${Math.round(type.speed / fastest * 100)}%`;
        meter.append(fill);
        speedRow.append(meter);
        const shellRow = el('span', 'row', 'shells');
        const pips = el('span', 'pips');
        for (let n = 0; n < MAX_SHELLS; n++) pips.append(el('i', n < type.shells ? 'on' : ''));
        shellRow.append(pips);
        stats.append(speedRow, shellRow);
        button.append(preview, el('span', 'name', type.name), stats, el('span', 'blurb', type.blurb));
        button.setAttribute('aria-label', `${type.name}: ${type.blurb}`);
        // Buttons give up focus after a click, so Space can't press them again.
        button.addEventListener('click', (event) => { event.currentTarget.blur(); choose(i, k); });
        list.append(button);
        return button;
    });
    const readyButton = el('button', 'ready-btn');
    readyButton.type = 'button';
    readyButton.addEventListener('click', (event) => { event.currentTarget.blur(); toggleReady(i); });
    col.append(head, list, readyButton);
    return { col, title, state, options, previews, readyButton };
});
const drawPreviews = () => garageCols.forEach(({ previews }, i) => previews.forEach((c, k) => renderer.drawPreview(c, k, i)));
drawPreviews();
renderer.onPaletteChange(drawPreviews);

function renderGarage() {
    const network = mode === 'host' || mode === 'guest';
    const readyKeys = mode === 'local' ? ['Q', 'M'] : ['Space', 'Space'];
    garageCols.forEach((view, i) => {
        const colour = i === 0 ? 'Copper' : 'Blue';
        const mine = canPick(i);
        view.title.textContent = network ? `${colour} (${mine ? 'you' : 'them'})` : colour;
        const away = network && !mine && !link?.isOpen;
        view.state.textContent = away ? 'Not connected' : garage.ready[i] ? 'Ready' : 'Choosing…';
        view.col.classList.toggle('ready', garage.ready[i]);
        view.options.forEach((button, k) => {
            button.setAttribute('aria-pressed', String(garage.picks[i] === k));
            button.disabled = !mine;
        });
        view.readyButton.hidden = !mine;
        view.readyButton.textContent = garage.ready[i] ? `Ready ✓ (${readyKeys[i]} to undo)` : `Ready (${readyKeys[i]})`;
    });
}

// Show the garage or the arena, whichever this moment needs.
function updateGarageView() {
    $('garage').hidden = !garage.open;
    $('arena').hidden = garage.open;
    $('controls-hint').hidden = garage.open;
    renderGarage();
    updateScoreboard();
}

// Keys in the garage: up/down (or left/right) to choose, fire to say ready.
function garageKey(code) {
    if (mode === 'local') {
        LOCAL_KEYS.forEach((map, i) => {
            if (code === map.up || code === map.left) cycle(i, -1);
            else if (code === map.down || code === map.right) cycle(i, 1);
            else if (code === map.fire) toggleReady(i);
        });
        return;
    }
    const direction = { KeyW: -1, KeyA: -1, ArrowUp: -1, ArrowLeft: -1, KeyS: 1, KeyD: 1, ArrowDown: 1, ArrowRight: 1 }[code];
    if (direction) cycle(myIndex(), direction);
    else if (NET_FIRE_KEYS.has(code)) toggleReady(myIndex());
}

// ————— Keyboard —————
const LOCAL_KEYS = [
    { up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD', fire: 'KeyQ' },
    { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', fire: 'KeyM' },
];
const NET_FIRE_KEYS = new Set(['Space', 'KeyQ', 'KeyM', 'Enter']);
const GAME_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyM', 'Space', 'Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const keys = new Set();

// In two-laptop mode either key set drives your own tank.
const myMask = () => {
    const any = (a, b) => keys.has(a) || keys.has(b);
    return (any('KeyW', 'ArrowUp') ? 1 : 0) | (any('KeyS', 'ArrowDown') ? 2 : 0)
        | (any('KeyA', 'ArrowLeft') ? 4 : 0) | (any('KeyD', 'ArrowRight') ? 8 : 0);
};
const localInput = (map) => ({ up: keys.has(map.up), down: keys.has(map.down), left: keys.has(map.left), right: keys.has(map.right) });
const currentInputs = () => (mode === 'local'
    ? LOCAL_KEYS.map(localInput)
    : [maskToInput(myMask()), maskToInput(host.guestMask)]);

const gameActive = () => mode && !$('game').hidden;
window.addEventListener('keydown', (event) => {
    if (!gameActive() || event.metaKey || event.ctrlKey || event.altKey) return;
    if (GAME_KEYS.has(event.code)) event.preventDefault();
    sound.unlock();
    if (event.repeat) return;
    if (garage.open) { garageKey(event.code); return; }
    keys.add(event.code);
    if (mode === 'local') {
        LOCAL_KEYS.forEach((map, i) => { if (event.code === map.fire) queueFire(game, i); });
    } else if (NET_FIRE_KEYS.has(event.code)) {
        if (mode === 'host') queueFire(game, 0);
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

// Host: the guest's keys. The fire count only ever grows; the host fires the difference.
function onHostMessage(msg) {
    if (msg.t === 'pick') {
        const pick = parsePick(msg);
        if (!pick) return;
        garage.picks[1] = pick.k;      // mid-match, the pick waits for the next garage
        if (garage.open) { garage.ready[1] = pick.ready; garageChanged(); }
        return;
    }
    const input = parseInput(msg);
    if (!input || input.n <= host.lastInputSeq) return;      // junk, stale or duplicate
    host.lastInputSeq = input.n;
    host.guestMask = input.k;
    host.lastInputAt = performance.now();
    for (; host.lastFire < input.f; host.lastFire++) queueFire(game, 1);
}

function onGuestMessage(msg) {
    if (msg.t === 'garage') {
        const state = parseGarage(msg);
        if (!state) return;
        if (!garage.open) garage.ready[1] = false;   // a fresh garage: nobody is ready yet
        garage.open = true;
        garage.picks[0] = state.picks[0];
        garage.ready[0] = state.ready[0];
        updateGarageView();
    } else if (msg.t === 'round') {
        const round = parseRound(msg);
        if (!round) return;
        Object.assign(game, round);
        game.walls = buildWalls(game.maze);
        guest.snapshots = [];
        guest.newestBulletId = 0;
        garage.open = false;
        garage.ready = [false, false];
        renderer.clearEffects();
        updateGarageView();
    } else if (msg.t === 's') {
        const snap = parseSnapshot(msg, game.maze);
        // Snapshots from another round can overtake the reliable 'round' message: skip them.
        if (!snap || snap.n <= guest.lastSnapSeq || snap.r !== game.round) return;
        guest.lastSnapSeq = snap.n;
        guest.lastSnapAt = performance.now();
        // Effects the guest works out for itself: a tank that just died, a shell just fired.
        const previous = guest.snapshots[guest.snapshots.length - 1];
        snap.tk.forEach((t, i) => { if (previous?.tk[i][3] === 1 && t[3] === 0) explode(i, t[0], t[1]); });
        const newest = Math.max(0, ...snap.b.map(b => b[0]));
        if (newest > guest.newestBulletId) {
            if (previous) sound.fire();
            guest.newestBulletId = newest;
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
        garage.ready[1] = false;
        if (!reconnected || (!game.maze && !garage.open)) openGarage();
        else link.send(garage.open ? garageMessage(garage.picks, garage.ready) : roundMessage(game));
    } else {
        // Wait for the host to say whether we're picking tanks or mid-match.
        game.maze = null;
        game.walls = [];
        garage.open = false;
        garage.ready = [false, false];
        link.send(pickMessage(garage.picks[1], false));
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
        if (mode === 'host') garage.ready[1] = false;
    }
    renderGarage();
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
    const you = mode === 'host' ? 0 : 1;
    for (const i of [0, 1]) {
        const colour = i === 0 ? 'Copper' : 'Blue';
        $(`name-${i}`).textContent = network ? `${colour} (${i === you ? 'you' : 'them'})` : colour;
    }
    $('controls-hint').innerHTML = network
        ? `You drive the <strong>${you === 0 ? 'copper' : 'blue'}</strong> tank: <kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> or arrow keys to drive, <kbd>Space</kbd> to fire.`
        : 'Copper: <kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> drive, <kbd>Q</kbd> fire. &nbsp; Blue: arrow keys drive, <kbd>M</kbd> fire.';
    $('garage-hint').innerHTML = network
        ? 'Pick your tank with <kbd>W</kbd> / <kbd>S</kbd> or <kbd>↑</kbd> / <kbd>↓</kbd> (or click one), then press <kbd>Space</kbd> when you\'re ready. The match starts when you both are.'
        : 'Copper: <kbd>W</kbd> / <kbd>S</kbd> to choose, <kbd>Q</kbd> when ready. &nbsp; Blue: <kbd>↑</kbd> / <kbd>↓</kbd> to choose, <kbd>M</kbd> when ready. The match starts when you both are.';
    updateGarageView();
}

function showMenu() {
    if (link?.isOpen) link.close();
    link = null;
    pairing?.destroy();
    pairing = null;
    mode = null;
    keys.clear();
    game.maze = null;
    garage.open = false;
    garage.ready = [false, false];
    $('game').hidden = true;
    $('pairing-wrap').hidden = true;
    $('mode-pick').hidden = false;
    $('about').hidden = false;
}

function updateScoreboard() {
    for (const i of [0, 1]) {
        $(`score-${i}`).textContent = game.scores[i];
        // The tank each player is driving, once a match is on.
        $(`type-${i}`).textContent = garage.open || !game.maze ? '' : `· ${TANK_TYPES[game.tankTypes[i]]?.name ?? ''}`;
    }
}

$('mode-local').addEventListener('click', () => {
    mode = 'local';
    sound.unlock();
    openGarage();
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
$('new-match-btn').addEventListener('click', (event) => { event.currentTarget.blur(); openGarage(); });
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
    return r === (mode === 'host' ? 0 : 1) ? 'You took the last round' : 'They took the last round';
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
    return null;
}

let lastFrame = performance.now(), accumulator = 0, lastView = null;
function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;
    if (!gameActive()) return;
    if (garage.open) {
        // Picking tanks: nothing to simulate or draw. The guest keeps up its input heartbeat
        // so the host doesn't count it as away when the match starts.
        if (mode === 'guest') sendInput(now);
        accumulator = 0;
        lastView = null;
        return;
    }
    let view = null;
    if (mode === 'local' || mode === 'host') {
        // The host pauses while the guest is silent (its tab hidden, or the link wobbling).
        const paused = mode === 'host' && (!link?.isOpen || link.state !== 'connected' || now - host.lastInputAt > SILENT_MS);
        if (!paused && game.maze) {
            accumulator += dt;
            const inputs = currentInputs();
            while (accumulator >= STEP) { step(game, STEP, inputs, simEvents); accumulator -= STEP; }
        } else {
            accumulator = 0;
        }
        if (mode === 'host') sendSnapshot(now, paused);
        if (game.maze) view = { tanks: game.tanks, bullets: game.bullets, phase: game.phase, paused, types: game.tankTypes };
    } else {
        sendInput(now);
        view = interpolate(guest.snapshots, link?.clockReady ? link.sharedNow() - INTERP_MS : Infinity);
        if (view) view.types = game.tankTypes;
    }
    renderer.draw(game.maze, game.walls, view, chooseBanner(view, now), dt);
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
    garage,
    makeMaze,
    sim,
};
