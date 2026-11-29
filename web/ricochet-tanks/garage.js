// Ricochet Tanks: the tank picker ("garage") each match starts in.
//
// One keyboard: both players pick on this laptop. Host: owns the garage, and picks[1] and
// ready[1] come from the guest's 'pick' messages. Guest: picks[1] and ready[1] are its own,
// and the host's side (and whether the garage is open at all) come from 'garage' messages.
// The points to win a match, and whether power-up crates turn up, are set on this laptop or by the host. Against the computer the
// player picks both tanks and how good the computer is, and the computer is always ready.

import { TANK_TYPES, MAX_SHELLS, MATCH_TARGETS, DEFAULT_TARGET, isTankType, isTarget } from './sim.js';
import { BOT_LEVELS, DEFAULT_LEVEL, isLevel } from './bot.js';
import { garageMessage, parseGarage, pickMessage, parsePick } from './net.js';

const $ = (id) => document.getElementById(id);
const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
};

/**
 * getMode(): null | 'local' | 'bot' | 'host' | 'guest'     getLink(): the open PeerLink or null
 * onStart({ picks, target, level, powerUps }): both players are ready (never called on the guest, which waits for 'round')
 * onViewChange(): the garage opened or closed, so the page can update what's around it
 */
export function createGarage({ renderer, getMode, getLink, onStart, onViewChange }) {
    const state = { open: false, picks: [0, 0], ready: [false, false], target: DEFAULT_TARGET, level: DEFAULT_LEVEL, powerUps: true };
    const myIndex = () => (getMode() === 'guest' ? 1 : 0);
    const canPick = (i) => getMode() === 'local' || getMode() === 'bot' || i === myIndex();
    const isComputer = (i) => getMode() === 'bot' && i === 1;
    const freshReady = () => [false, getMode() === 'bot'];
    const isNetwork = () => getMode() === 'host' || getMode() === 'guest';
    const send = (msg) => { const link = getLink(); if (link?.isOpen) link.send(msg); };

    // After any change: tell the other laptop, and start once both players are ready.
    function changed() {
        if (getMode() === 'guest') send(pickMessage(state.picks[1], state.ready[1]));
        if (getMode() === 'host') send(garageMessage(state.picks, state.ready, state.target, state.powerUps));
        if (getMode() !== 'guest' && state.ready.every(Boolean)) {
            close();
            onStart({ picks: state.picks.slice(), target: state.target, level: state.level, powerUps: state.powerUps });
        } else {
            render();
        }
    }

    function open() {
        state.open = true;
        state.ready = freshReady();
        if (getMode() === 'host') send(garageMessage(state.picks, state.ready, state.target, state.powerUps));
        updateView();
    }

    function close() {
        state.open = false;
        state.ready = freshReady();
        updateView();
    }

    function choose(i, k) {
        if (!state.open || !canPick(i) || !isTankType(k)) return;
        state.picks[i] = k;
        state.ready[i] = isComputer(i);   // changing your mind takes back "ready"
        changed();
    }
    const cycle = (i, delta) => choose(i, (state.picks[i] + delta + TANK_TYPES.length) % TANK_TYPES.length);

    // A different goal is a different match, so both players confirm again.
    function setTarget(target) {
        if (!state.open || getMode() === 'guest' || !isTarget(target) || target === state.target) return;
        state.target = target;
        state.ready = freshReady();
        changed();
    }

    function setPowerUps(on) {
        if (!state.open || getMode() === 'guest' || on === state.powerUps) return;
        state.powerUps = on;
        state.ready = freshReady();
        changed();
    }

    function setLevel(level) {
        if (!state.open || getMode() !== 'bot' || !isLevel(level)) return;
        state.level = level;
        render();
    }

    function toggleReady(i) {
        if (!state.open || !canPick(i) || isComputer(i)) return;
        state.ready[i] = !state.ready[i];
        changed();
    }

    // The picker columns, built once: a button per tank type with a preview and its stats.
    const fastest = Math.max(...TANK_TYPES.map(t => t.speed));
    const columns = [0, 1].map((i) => {
        const col = $(`garage-${i}`);
        const head = el('div', 'garage-head');
        const swatch = el('span', 'swatch');
        swatch.style.background = i === 0 ? 'var(--copper)' : 'var(--guest)';
        const title = el('h2');
        const status = el('span', 'garage-state');
        head.append(swatch, title, status);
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
        return { col, title, status, options, previews, readyButton };
    });
    // "First to: 3 5 10 Endless", below the columns.
    const targetRow = $('garage-target');
    targetRow.append(el('span', 'label', 'First to'));
    const targetButtons = MATCH_TARGETS.map((target) => {
        const button = el('button', 'target-option', target ? String(target) : 'Endless');
        button.type = 'button';
        button.dataset.target = target;
        button.addEventListener('click', (event) => { event.currentTarget.blur(); setTarget(target); });
        targetRow.append(button);
        return button;
    });

    // "Power-ups: On Off".
    const powersRow = $('garage-powers');
    powersRow.append(el('span', 'label', 'Power-ups'));
    const powerButtons = [true, false].map((on) => {
        const button = el('button', 'target-option', on ? 'On' : 'Off');
        button.type = 'button';
        button.dataset.powers = on ? 'on' : 'off';
        button.addEventListener('click', (event) => { event.currentTarget.blur(); setPowerUps(on); });
        powersRow.append(button);
        return button;
    });

    // "Computer: Easy Normal Hard", only against the computer.
    const levelRow = $('garage-level');
    levelRow.append(el('span', 'label', 'Computer'));
    const levelButtons = BOT_LEVELS.map((level, k) => {
        const button = el('button', 'target-option', level.name);
        button.type = 'button';
        button.dataset.level = k;
        button.addEventListener('click', (event) => { event.currentTarget.blur(); setLevel(k); });
        levelRow.append(button);
        return button;
    });

    const drawPreviews = () => columns.forEach(({ previews }, i) => previews.forEach((c, k) => renderer.drawPreview(c, k, i)));
    drawPreviews();
    renderer.onPaletteChange(drawPreviews);

    function render() {
        const network = isNetwork();
        const readyKeys = getMode() === 'local' ? ['Q', 'M'] : ['Space', 'Space'];
        const bot = getMode() === 'bot';
        columns.forEach((view, i) => {
            const colour = i === 0 ? 'Copper' : 'Blue';
            const mine = canPick(i);
            view.title.textContent = network ? `${colour} (${mine ? 'you' : 'them'})`
                : bot ? (i === 0 ? 'Copper (you)' : 'Computer') : colour;
            const away = network && !mine && !getLink()?.isOpen;
            view.status.textContent = away ? 'Not connected' : state.ready[i] ? 'Ready' : 'Choosing…';
            view.col.classList.toggle('ready', state.ready[i]);
            view.options.forEach((button, k) => {
                button.setAttribute('aria-pressed', String(state.picks[i] === k));
                button.disabled = !mine;
            });
            view.readyButton.hidden = !mine || isComputer(i);
            view.readyButton.textContent = state.ready[i] ? `Ready ✓ (${readyKeys[i]} to undo)` : `Ready (${readyKeys[i]})`;
        });
        targetButtons.forEach((button) => {
            button.setAttribute('aria-pressed', String(Number(button.dataset.target) === state.target));
            button.disabled = getMode() === 'guest';
        });
        powerButtons.forEach((button) => {
            button.setAttribute('aria-pressed', String((button.dataset.powers === 'on') === state.powerUps));
            button.disabled = getMode() === 'guest';
        });
        levelRow.hidden = !bot;
        levelButtons.forEach((button, k) => button.setAttribute('aria-pressed', String(state.level === k)));
    }

    // Show the garage or the arena, whichever this moment needs.
    function updateView() {
        $('garage').hidden = !state.open;
        $('arena').hidden = state.open;
        $('controls-hint').hidden = state.open;
        render();
        onViewChange();
    }

    return {
        state, open, close, choose, cycle, toggleReady, setTarget, setPowerUps, setLevel, render, updateView,

        // Host: the guest's pick. Mid-match it just waits for the next garage.
        onPick(msg) {
            const pick = parsePick(msg);
            if (!pick) return;
            state.picks[1] = pick.k;
            if (state.open) { state.ready[1] = pick.ready; changed(); }
        },

        // Guest: the host's side of the garage, which also means the garage is open.
        onGarage(msg) {
            const update = parseGarage(msg);
            if (!update) return;
            if (!state.open) state.ready[1] = false;   // a fresh garage: nobody is ready yet
            state.open = true;
            state.picks[0] = update.picks[0];
            state.ready[0] = update.ready[0];
            // The host changed the match settings: confirm again.
            if (update.target !== state.target || update.powerUps !== state.powerUps) state.ready[1] = false;
            state.target = update.target;
            state.powerUps = update.powerUps;
            updateView();
        },
    };
}
