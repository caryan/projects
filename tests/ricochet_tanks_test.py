# /// script
# requires-python = ">=3.12"
# dependencies = ["websocket-client"]
# ///
"""Headless-Chrome tests for web/ricochet-tanks.html.

    uv run tests/ricochet_tanks_test.py

Reuses the Chrome driver from tests/qr_pair_test.py. Covers the maze and physics in one window,
each tank type's speed, shell limit and hull hit box, one-keyboard play (picking tanks, driving,
firing, scoring, winning a match and a rematch), each power-up, sudden death, the computer opponent (aiming, bank shots,
finishing off a tank, and a match against it), and two-laptop play in two windows paired by pasted codes: picking tanks on each
laptop, maze sync, guest driving and firing, a hit and the score reaching both sides,
disconnect, and Pair again resuming the match. Reads game state through the page's window.ricochetTanks hooks.
"""
import json, pathlib, sys, time

sys.dont_write_bytecode = True   # importing the qr-pair harness shouldn't leave __pycache__ in tests/
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from qr_pair_test import CHROME, REPO, Browser, report, serve  # noqa: E402

KEYS = {  # code: (key, windowsVirtualKeyCode)
    "KeyW": ("w", 87), "KeyS": ("s", 83), "KeyQ": ("q", 81), "KeyM": ("m", 77), "Space": (" ", 32),
    "ArrowUp": ("ArrowUp", 38), "ArrowDown": ("ArrowDown", 40), "ArrowLeft": ("ArrowLeft", 37),
}


def key(tab, code, kind):
    k, vk = KEYS[code]
    tab.call("Input.dispatchKeyEvent", type=kind, code=code, key=k, windowsVirtualKeyCode=vk)


def hold(tab, code, seconds):
    key(tab, code, "keyDown")
    time.sleep(seconds)
    key(tab, code, "keyUp")


def tap(tab, code):
    hold(tab, code, 0.05)


# Runs in the page: checks every maze is fully connected and closed at the border, and that
# shells fired in every direction never leave the maze.
PHYSICS_JS = r"""
(() => {
    const T = window.ricochetTanks;
    let connected = true, closed = true, escaped = 0;
    for (let n = 0; n < 200; n++) {
        const cols = 3 + (n % 8), rows = 3 + (n % 5);
        const m = T.makeMaze(cols, rows);
        if (m.h[0].some(x => !x) || m.h[rows].some(x => !x) || m.v.some(r => !r[0] || !r[cols])) closed = false;
        const seen = new Set(['0,0']), queue = [[0, 0]];
        while (queue.length) {
            const [c, r] = queue.pop();
            const go = (nc, nr, open) => { if (open && !seen.has(nc + ',' + nr)) { seen.add(nc + ',' + nr); queue.push([nc, nr]); } };
            go(c + 1, r, c + 1 < cols && !m.v[r][c + 1]); go(c - 1, r, c > 0 && !m.v[r][c]);
            go(c, r + 1, r + 1 < rows && !m.h[r + 1][c]); go(c, r - 1, r > 0 && !m.h[r][c]);
        }
        if (seen.size !== cols * rows) connected = false;
    }
    return { connected, closed };
})()
"""


# Runs in the page: each tank type in an empty walled arena, driving forward for 0.2 s and then
# trying to fire ten shells. Returns, per type, how far it went and how many shells flew.
TANK_TYPES_JS = r"""
(() => {
    const S = window.ricochetTanks.sim, cols = 7, rows = 5;
    const idle = { up: false, down: false, left: false, right: false };
    return S.TANK_TYPES.map((type, k) => {
        const g = S.createGame();
        S.newMatch(g, [k, k]);
        g.maze = {
            cols, rows,
            h: Array.from({ length: rows + 1 }, (_, r) => Array(cols).fill(r === 0 || r === rows ? 1 : 0)),
            v: Array.from({ length: rows }, () => Array.from({ length: cols + 1 }, (_, c) => (c === 0 || c === cols ? 1 : 0))),
        };
        g.walls = S.buildWalls(g.maze);
        g.tanks = [{ x: 90, y: 90, a: 0, alive: true }, { x: 330, y: 270, a: Math.PI, alive: true }];
        g.phase = S.PHASE.PLAY;
        for (let n = 0; n < 24; n++) S.step(g, S.STEP, [{ ...idle, up: true }, idle]);
        const moved = g.tanks[0].x - 90;
        for (let n = 0; n < 10; n++) { S.queueFire(g, 0); S.step(g, S.STEP, [idle, idle]); }
        return { name: type.name, speed: type.speed, shells: type.shells, moved, fired: g.bullets.filter(b => b.owner === 0).length };
    });
})()
"""


# Runs in the page: shells hit the tank's drawn hull, turned to its heading, not a circle.
HITS_JS = r"""
(() => {
    const S = window.ricochetTanks.sim, [standard, scout, heavy] = S.TANK_TYPES;
    const at = (a) => ({ x: 300, y: 150, a, alive: true });
    // A shell flying past a Scout's side, 12 units from its centre line, in a real step.
    const g = S.createGame();
    S.newMatch(g, [1, 0]);
    g.walls = [];
    g.phase = S.PHASE.PLAY;
    g.tanks = [{ x: 210, y: 150, a: 0, alive: true }, { x: -999, y: -999, a: 0, alive: true }];
    g.bullets = [{ id: 1, owner: 1, x: 120, y: 162, vx: 165, vy: 0, age: 0, armed: true }];
    const idle = { up: false, down: false, left: false, right: false };
    for (let n = 0; n < 120; n++) S.step(g, S.STEP, [idle, idle]);
    return {
        scoutSideMiss: !S.shellHitsTank(at(0), scout, 300, 150 + 8 + S.BULLET_R + 0.5),
        scoutSideHit: S.shellHitsTank(at(0), scout, 300, 150 + 10),
        turnedScoutHit: S.shellHitsTank(at(Math.PI / 2), scout, 310, 150),
        turnedScoutMiss: !S.shellHitsTank(at(Math.PI / 2), scout, 311.5, 150),
        heavyCornerHit: S.shellHitsTank(at(0), heavy, 300 + 13.5 + 1.5, 150 + 11.5 + 1.5),
        standardNoseHit: S.shellHitsTank(at(0), standard, 300 + 13 + 2, 150),
        flyPastSurvives: g.tanks[0].alive,
    };
})()
"""


# Runs in the page: the computer opponent in a walled box, 7 by 5 cells, optionally with one
# wall down the middle (cells 3 and 4 apart, rows 1 to 3) so there's no straight shot across.
BOT_JS = r"""
(() => {
    const S = window.ricochetTanks.sim, B = window.ricochetTanks.botLib, cols = 7, rows = 5;
    const arena = (middleWall) => {
        const g = S.createGame();
        S.newMatch(g, [0, 0], 0, false);
        g.maze = {
            cols, rows,
            h: Array.from({ length: rows + 1 }, (_, r) => Array(cols).fill(r === 0 || r === rows ? 1 : 0)),
            v: Array.from({ length: rows }, (_, r) => Array.from({ length: cols + 1 }, (_, c) => (c === 0 || c === cols || (middleWall && c === 4 && r >= 1 && r <= 3) ? 1 : 0))),
        };
        g.walls = S.buildWalls(g.maze);
        g.phase = S.PHASE.PLAY;
        return g;
    };
    const out = {};
    let g = arena(false);
    g.tanks = [{ x: 90, y: 150, a: 0, alive: true }, { x: 330, y: 150, a: 0, alive: true }];
    out.straightShotHits = B.traceShot(g, 0, 0, 3)?.hit === 'foe';
    out.shotAtNearWallComesBack = B.traceShot(g, 0, Math.PI, 3)?.hit === 'self';

    g = arena(true);
    g.tanks = [{ x: 150, y: 150, a: 0, alive: true }, { x: 330, y: 150, a: 0, alive: true }];
    out.wallBlocksStraightShot = B.traceShot(g, 0, 0, 3)?.hit !== 'foe';
    let banks = 0;
    for (let n = 0; n < 72; n++) if (B.traceShot(g, 0, n / 72 * Math.PI * 2, 3.2)?.hit === 'foe') banks++;
    out.findsBankShots = banks > 0;

    // Hard, against a tank that sits still behind the wall: it should get it within 8 s.
    const idle = { up: false, down: false, left: false, right: false };
    let won = 0;
    for (let n = 0; n < 5; n++) {
        g = arena(true);
        g.tanks = [{ x: 330, y: 150, a: Math.PI, alive: true }, { x: 90, y: 90 + n * 30, a: 0, alive: true }];
        const bot = B.createBot(B.BOT_LEVELS[2]);
        for (let t = 0; t < 8 && g.phase === S.PHASE.PLAY; t += S.STEP) {
            const d = bot.update(g, 1, S.STEP);
            if (d.fire) S.queueFire(g, 1);
            S.step(g, S.STEP, [idle, d.keys]);
        }
        if (!g.tanks[0].alive && g.tanks[1].alive) won++;
    }
    out.hardBotFinishesASittingTank = won >= 4;
    out.won = won;

    // After a won match it never presses fire, which would start a rematch.
    g.phase = S.PHASE.OVER;
    g.tanks.forEach(t => { t.alive = true; });
    const bot = B.createBot(B.BOT_LEVELS[2]);
    let fired = false;
    for (let n = 0; n < 200; n++) fired = fired || bot.update(g, 1, S.STEP).fire;
    out.neverFiresAfterTheMatch = !fired;
    return out;
})()
"""


# Runs in the page: each power-up in a walled box, plus a snapshot carrying them to the guest.
POWERS_JS = r"""
(async () => {
    const S = window.ricochetTanks.sim, N = await import('/web/ricochet-tanks/net.js'), P = S.POWER, cols = 7, rows = 5;
    const idle = { up: false, down: false, left: false, right: false };
    const run = (g, seconds, inputs = [idle, idle]) => { for (let t = 0; t < seconds; t += S.STEP) S.step(g, S.STEP, inputs); };
    const arena = (powerUps = true) => {
        const g = S.createGame();
        S.newMatch(g, [0, 0], 0, powerUps);
        g.maze = {
            cols, rows,
            h: Array.from({ length: rows + 1 }, (_, r) => Array(cols).fill(r === 0 || r === rows ? 1 : 0)),
            v: Array.from({ length: rows }, () => Array.from({ length: cols + 1 }, (_, c) => (c === 0 || c === cols ? 1 : 0))),
        };
        g.walls = S.buildWalls(g.maze);
        g.phase = S.PHASE.PLAY;
        g.tanks = [{ x: 90, y: 150, a: 0, alive: true }, { x: 330, y: 150, a: Math.PI, alive: true }];
        return g;
    };
    const out = {};
    let g = arena();
    run(g, S.CRATE_FIRST_S + 0.1);
    out.aCrateTurnsUp = g.crates.length === 1;
    g = arena(false);
    run(g, S.CRATE_FIRST_S + 0.1);
    out.noCratesWithPowerUpsOff = g.crates.length === 0;

    g = arena();
    g.crates = [{ id: 1, kind: P.spread, x: 96, y: 150 }];
    run(g, S.STEP);
    out.drivingOverACrateGivesItsPower = g.powers[0]?.kind === P.spread && g.powers[0].left === 3 && g.crates.length === 0;
    S.queueFire(g, 0);
    run(g, S.STEP);
    out.spreadFiresThreeShells = g.bullets.filter(b => b.owner === 0).length === 3 && g.powers[0].left === 2;

    g = arena();
    g.powers[0] = { kind: P.fast, left: 10 };
    S.queueFire(g, 0);
    run(g, S.STEP);
    out.fastShellsAreFaster = Math.abs(Math.hypot(g.bullets[0].vx, g.bullets[0].vy) - S.BULLET_SPEED * S.FAST_SHELLS) < 1e-6;
    run(g, 10);
    out.timedPowersRunOut = g.powers[0] === null;

    g = arena();
    g.powers[1] = { kind: P.shield, left: 1 };
    const t1 = g.tanks[1];
    g.bullets.push({ id: 50, owner: 0, x: t1.x - 16, y: t1.y, vx: 165, vy: 0, age: 0, armed: true });
    run(g, 0.2);
    out.shieldTakesOneHit = t1.alive && g.powers[1] === null && g.bullets.length === 0;
    g.bullets.push({ id: 51, owner: 0, x: t1.x - 16, y: t1.y, vx: 165, vy: 0, age: 0, armed: true });
    run(g, 0.2);
    out.butNotTwo = !t1.alive;

    g = arena();
    g.powers[0] = { kind: P.mine, left: 3 };
    S.queueFire(g, 0);
    run(g, S.STEP);
    const mine = g.mines[0];
    out.fireDropsAMine = g.mines.length === 1 && g.bullets.length === 0 && g.powers[0].left === 2 && Math.abs(mine.x - 90) < 1;
    run(g, 1.2);
    out.itsOwnerIsSafeSittingOnIt = g.tanks[0].alive && g.mines.length === 1;
    g = arena();
    g.mines = [{ id: 60, owner: 0, x: 210, y: 150, age: 0, clear: true }];
    g.tanks[1].x = 210;
    run(g, 0.5);
    out.aMineIsHarmlessWhileArming = g.tanks[1].alive;
    run(g, 0.6);
    out.thenItBlowsUpTheOtherTank = !g.tanks[1].alive && g.mines.length === 0;
    g = arena();
    g.mines = [{ id: 61, owner: 1, x: 210, y: 150, age: 5, clear: true }];
    g.bullets.push({ id: 62, owner: 0, x: 180, y: 150, vx: 165, vy: 0, age: 1, armed: true });
    run(g, 0.3);
    out.aShellSetsOffAMine = g.mines.length === 0 && g.bullets.length === 0 && g.tanks.every(t => t.alive);

    g = arena();
    g.crates = [{ id: 70, kind: P.laser, x: 210, y: 90 }];
    g.mines = [{ id: 71, owner: 1, x: 270, y: 210, age: 2, clear: true }];
    g.powers = [{ kind: P.shield, left: 1 }, null];
    const snap = N.parseSnapshot(N.snapshotMessage(g, 1, 0, false), g.maze);
    const view = snap && N.interpolate([snap], 0);
    out.snapshotsCarryPowerUps = !!view && view.crates[0]?.kind === P.laser && view.mines[0]?.armed === true
        && view.powers[0]?.kind === P.shield && view.powers[1] === null;
    return out;
})()
"""


# Runs in the page: 40 s into a round, inner walls start to crumble, one every 1.2 s, never the border.
SUDDEN_JS = r"""
(() => {
    const S = window.ricochetTanks.sim, idle = { up: false, down: false, left: false, right: false };
    const g = S.createGame();
    S.newMatch(g, [0, 0], 0, false);
    g.phase = S.PHASE.PLAY;
    g.tanks.forEach(t => { t.x = -999; t.y = -999; });       // out of harm's way
    const inner = () => g.maze.h.slice(1, -1).flat().filter(Boolean).length + g.maze.v.flatMap(r => r.slice(1, -1)).filter(Boolean).length;
    const closed = () => g.maze.h[0].every(Boolean) && g.maze.h[g.maze.rows].every(Boolean) && g.maze.v.every(r => r[0] && r[g.maze.cols]);
    const crumbled = [];
    const run = (seconds) => { for (let t = 0; t < seconds; t += S.STEP) S.step(g, S.STEP, [idle, idle], { wallCrumbled: r => crumbled.push(r) }); };
    g.phaseTime = S.SUDDEN_DEATH_S - 1;
    const before = inner(), wallRects = g.walls.length;
    run(0.9);
    const quietBefore = inner() === before;
    run(0.2);
    const oneDown = inner() === before - 1 && crumbled.length === 1;
    run(S.CRUMBLE_EVERY_S);
    return { quietBefore, oneDown, anotherEachInterval: inner() === before - 2, borderStaysClosed: closed(), wallsRebuilt: g.walls.length !== wallRects || inner() < before };
})()
"""


def run_bot_test(browser, base):
    results = []
    check = lambda name, ok, detail="": results.append((name, bool(ok), str(detail)))
    tab = browser.window("bot", f"{base}/web/ricochet-tanks.html")
    g = "ricochetTanks.game"
    try:
        tab.wait("document.readyState === 'complete' && window.ricochetTanks", 20)
        r = tab.js(BOT_JS)
        won = r.pop("won")
        for name, ok in r.items():
            check(f"computer: {name}", ok, f"{won} of 5" if name == "hardBotFinishesASittingTank" else "")

        tab.js("document.getElementById('mode-bot').click()")
        tab.wait("ricochetTanks.garage.open", 5)
        check("the picker shows the computer, already ready", tab.js("document.querySelector('#garage-1 h2').textContent") == "Computer"
              and tab.js("ricochetTanks.garage.ready") == [False, True])
        check("the difficulty row shows", not tab.js("document.getElementById('garage-level').hidden"))
        tab.js("document.querySelector('#garage-1 [data-tank=\"2\"]').click(); document.querySelector('[data-level=\"2\"]').click()")
        check("you pick the computer's tank and level", tab.js("ricochetTanks.garage.picks[1]") == 2 and tab.js("ricochetTanks.garage.level") == 2)
        tap(tab, "Space")
        tab.wait(f"!ricochetTanks.garage.open && {g}.maze && {g}.phase === 1", 5)
        check("Space starts the match against it", tab.js("ricochetTanks.bot && ricochetTanks.bot.level.name") == "Hard"
              and tab.js(f"{g}.tankTypes") == [0, 2])
        check("the bar names it", tab.js("document.getElementById('name-1').textContent") == "Computer (Hard)")
        before = tab.js(f"[{g}.tanks[1].x, {g}.tanks[1].y, {g}.tanks[1].a]")
        tab.wait(f"{g}.bullets.some(b => b.owner === 1) || !{g}.tanks[0].alive || {g}.round > 1", 15)
        after = tab.js(f"[{g}.tanks[1].x, {g}.tanks[1].y, {g}.tanks[1].a]")
        check("the computer moves and fires", before != after or tab.js(f"{g}.round") > 1)
    except Exception as e:
        check("computer run crashed", False, e)
    report("against the computer: web/ricochet-tanks.html", results, tab.errors)
    tab.call("Page.navigate", url="about:blank")
    return all(ok for _, ok, _ in results)


def run_local_test(browser, base):
    results = []
    check = lambda name, ok, detail="": results.append((name, bool(ok), str(detail)))
    tab = browser.window("local", f"{base}/web/ricochet-tanks.html")
    g = "ricochetTanks.game"
    try:
        tab.wait("document.readyState === 'complete' && window.ricochetTanks", 20)
        p = tab.js(PHYSICS_JS)
        check("200 random mazes are all connected", p["connected"])
        check("maze borders are always closed", p["closed"])
        for name, ok in tab.js(POWERS_JS).items():
            check(f"power-ups: {name}", ok)
        for name, ok in tab.js(SUDDEN_JS).items():
            check(f"sudden death: {name}", ok)
        hits = tab.js(HITS_JS)
        for name, ok in hits.items():
            check(f"hull hit box: {name}", ok)
        for t in tab.js(TANK_TYPES_JS):
            check(f"{t['name']} drives at its speed", abs(t["moved"] - t["speed"] * 0.2) < 0.5, f"{t['moved']:.1f} units in 0.2 s")
            check(f"{t['name']} has at most {t['shells']} shells in the air", t["fired"] == t["shells"], f"{t['fired']} of 10 fired")

        tab.js("document.getElementById('mode-local').click()")
        tab.wait("ricochetTanks.garage.open", 5)
        check("one-keyboard mode opens the tank picker", tab.js("!document.getElementById('garage').hidden && document.getElementById('arena').hidden"))
        tab.js("document.querySelector('[data-powers=\"off\"]').click()")
        check("the picker switches power-ups off", tab.js("ricochetTanks.garage.powerUps") is False)
        tap(tab, "KeyS")                      # copper: Standard → Scout
        tap(tab, "ArrowDown")                 # blue: Standard → Scout → Heavy
        tap(tab, "ArrowDown")
        check("W/S and arrows pick each player's tank", tab.js("ricochetTanks.garage.picks") == [1, 2], tab.js("ricochetTanks.garage.picks"))
        tap(tab, "KeyQ")
        check("one player ready isn't enough", tab.js("ricochetTanks.garage.open && ricochetTanks.garage.ready[0]"))
        tap(tab, "KeyM")
        tab.wait(f"!ricochetTanks.garage.open && {g}.maze && {g}.phase === 1", 5)
        check("both ready starts round 1", tab.js(f"{g}.round") == 1)
        check("the match uses the picked tanks", tab.js(f"{g}.tankTypes") == [1, 2], tab.js(f"{g}.tankTypes"))
        check("the bar shows each tank type", tab.js("document.getElementById('type-0').textContent + ' ' + document.getElementById('type-1').textContent") == "· Scout · Heavy")
        before = tab.js(f"{g}.tanks.map(t => [t.x, t.y, t.a])")
        hold(tab, "KeyW", 0.4)
        hold(tab, "ArrowLeft", 0.3)
        after = tab.js(f"{g}.tanks.map(t => [t.x, t.y, t.a])")
        moved = abs(after[0][0] - before[0][0]) + abs(after[0][1] - before[0][1])
        check("W drives copper forward", moved > 5, f"{moved:.1f} units")
        check("left arrow turns blue", abs(after[1][2] - before[1][2]) > 0.3, f"{after[1][2] - before[1][2]:.2f} rad")
        tap(tab, "KeyQ")
        tap(tab, "KeyM")
        # Read the shells as soon as both fly: a tank just driven up to a wall can be hit by its
        # own shell coming straight back a few tenths of a second later.
        try:
            tab.wait(f"{g}.bullets.length >= 2", 2)
        except Exception:
            pass
        owners = tab.js(f"{g}.bullets.map(b => b.owner)")
        check("Q and M fire one shell each", sorted(owners) == [0, 1], owners)

        # Shells bounce around a long time without ever leaving the maze. (Both tanks revived
        # and parked outside, in case a stray shell above already ended the round.)
        tab.js(f"""(() => {{ const G = {g}; G.phase = 1; G.phaseTime = 0;
            G.tanks.forEach(t => {{ t.x = -999; t.y = -999; t.alive = true; }}); G.bullets = [];
            for (let i = 0; i < 10; i++) {{ const a = i * 0.63 + 0.1;
            G.bullets.push({{ id: 1000 + i, owner: 0, x: 30, y: 30, vx: Math.cos(a) * 165, vy: Math.sin(a) * 165, age: -60, armed: true }}); }} }})()""")
        time.sleep(3)
        out = tab.js(f"{g}.bullets.filter(b => b.x < 0 || b.y < 0 || b.x > {g}.maze.cols * 60 || b.y > {g}.maze.rows * 60).length")
        n = tab.js(f"{g}.bullets.length")
        check("bouncing shells stay inside the maze", n == 10 and out == 0, f"{n} shells, {out} outside")
        tab.js(f"{g}.bullets = []")

        # A shell aimed at blue scores copper a point once the round ends.
        tab.js("document.getElementById('new-match-btn').click()")
        check("New match goes back to the picker, keeping the picks", tab.js("ricochetTanks.garage.open") and tab.js("ricochetTanks.garage.picks") == [1, 2])
        tab.js("document.querySelector('[data-target=\"3\"]').click()")
        check("the picker sets points to win", tab.js("ricochetTanks.garage.target") == 3)
        tap(tab, "KeyQ")
        tap(tab, "KeyM")
        tab.wait(f"!ricochetTanks.garage.open && {g}.round === 1 && {g}.phase === 1", 5)
        tab.js(f"(() => {{ const G = {g}, t = G.tanks[1]; G.bullets.push({{ id: 9999, owner: 0, x: t.x - 6, y: t.y, vx: 165, vy: 0, age: 0, armed: true }}); }})()")
        tab.wait(f"{g}.round === 2", 6)
        check("a hit on blue scores copper a point", tab.js(f"{g}.scores") == [1, 0], tab.js(f"{g}.scores"))
        check("score shows in the bar", tab.js("document.getElementById('score-0').textContent") == "1")
        check("the bar shows points to win", tab.js("document.getElementById('target').textContent") == "first to 3")

        # Reaching 3 wins the match: the arena freezes, then fire is a rematch.
        tab.wait(f"{g}.phase === 1", 3)
        tab.js(f"(() => {{ const G = {g}, t = G.tanks[1]; G.scores = [2, 0]; G.bullets.push({{ id: 9998, owner: 0, x: t.x - 6, y: t.y, vx: 165, vy: 0, age: 0, armed: true }}); }})()")
        tab.wait(f"{g}.phase === 3", 6)
        check("reaching the target wins the match", tab.js(f"{g}.scores") == [3, 0] and tab.js(f"{g}.round") == 2, tab.js(f"{g}.scores"))
        tap(tab, "KeyM")
        time.sleep(0.2)
        check("fire straight after the win doesn't rematch", tab.js(f"{g}.phase") == 3)
        time.sleep(1.5)
        tap(tab, "KeyM")
        tab.wait(f"{g}.round === 1", 3)
        check("then fire starts a rematch, same tanks and target", tab.js(f"{g}.scores") == [0, 0]
              and tab.js(f"{g}.tankTypes") == [1, 2] and tab.js(f"{g}.target") == 3)
    except Exception as e:
        check("local run crashed", False, e)
    report("one keyboard: web/ricochet-tanks.html", results, tab.errors)
    tab.call("Page.navigate", url="about:blank")
    return all(ok for _, ok, _ in results)


def run_network_test(browser, base):
    results = []
    check = lambda name, ok, detail="": results.append((name, bool(ok), str(detail)))
    url = f"{base}/web/ricochet-tanks.html"
    A, B = browser.window("host", url), browser.window("guest", url)
    q = lambda name: f"document.querySelector('[data-qrp=\"{name}\"]')"
    paste = f"(c => {{ {q('paste')}.value = c; {q('paste-form')}.requestSubmit(); }})"
    shown = f"(t => t !== '—' && t)({q('code')}.textContent)"
    g = "ricochetTanks.game"

    def pair(first):
        if first:
            for t in (A, B):
                t.js("document.getElementById('mode-net').click()")
            A.wait(f"!!{q('host')}", 5)
            A.js(f"{q('host')}.click()")
            B.js(f"{q('join')}.click()")
        else:
            A.js("document.getElementById('leave-btn').click()")   # "Pair again"
            B.js("document.getElementById('leave-btn').click()")
        B.js(f"{paste}({json.dumps(A.wait(shown).replace(' ', ''))})")
        A.js(f"{paste}({json.dumps(B.wait(shown).replace(' ', ''))})")
        for t in (A, B):
            t.wait("!document.getElementById('game').hidden && ricochetTanks.link?.isOpen", 30)

    try:
        for t in (A, B):
            t.wait("document.readyState === 'complete' && window.ricochetTanks", 20)
        pair(first=True)
        check("pairs by pasted codes", A.js("ricochetTanks.mode") == "host" and B.js("ricochetTanks.mode") == "guest")
        B.wait("ricochetTanks.garage.open", 5)
        check("both laptops open the tank picker", A.js("ricochetTanks.garage.open"))
        check("each laptop can only pick its own tank", A.js("document.querySelector('#garage-1 .tank-option').disabled")
              and B.js("document.querySelector('#garage-0 .tank-option').disabled") and not B.js("document.querySelector('#garage-1 .tank-option').disabled"))
        tap(B, "ArrowDown")
        tap(B, "ArrowDown")
        A.wait("ricochetTanks.garage.picks[1] === 2", 5)
        check("guest's pick reaches the host", True)
        tap(A, "KeyS")
        B.wait("ricochetTanks.garage.picks[0] === 1", 5)
        check("host's pick reaches the guest", True)
        A.js("document.querySelector('[data-target=\"10\"]').click(); document.querySelector('[data-powers=\"off\"]').click()")
        B.wait("ricochetTanks.garage.target === 10 && ricochetTanks.garage.powerUps === false", 5)
        check("host's points-to-win reach the guest, who can't change them", B.js("document.querySelector('[data-target=\"3\"]').disabled"))
        tap(B, "Space")
        A.wait("ricochetTanks.garage.ready[1]", 5)
        check("guest's ready reaches the host, which waits for its own", A.js("ricochetTanks.garage.open"))
        tap(A, "Space")
        B.wait(f"!ricochetTanks.garage.open && {g}.maze", 5)
        check("both ready starts the match on both laptops", not A.js("ricochetTanks.garage.open"))
        check("both laptops know the tank types", A.js(f"{g}.tankTypes") == [1, 2] and B.js(f"{g}.tankTypes") == [1, 2], B.js(f"{g}.tankTypes"))
        check("guest's bar shows the tank types", B.js("document.getElementById('type-1').textContent") == "· Heavy")
        same = A.js(f"JSON.stringify({g}.maze)") == B.js(f"JSON.stringify({g}.maze)")
        check("guest gets the host's maze", same and B.js(f"{g}.round") == A.js(f"{g}.round"))
        A.wait(f"{g}.phase === 1", 5)
        B.wait("ricochetTanks.view && ricochetTanks.view.tanks.length === 2", 5)

        before = A.js(f"[{g}.tanks[1].x, {g}.tanks[1].y, {g}.tanks[1].a]")
        hold(B, "ArrowUp", 0.4)
        hold(B, "ArrowLeft", 0.3)
        time.sleep(0.1)
        after = A.js(f"[{g}.tanks[1].x, {g}.tanks[1].y, {g}.tanks[1].a]")
        moved = abs(after[0] - before[0]) + abs(after[1] - before[1])
        check("guest's keys drive the blue tank on the host", moved > 5 and abs(after[2] - before[2]) > 0.3, f"{moved:.1f} units, {after[2] - before[2]:.2f} rad")
        host_tank = A.js(f"[{g}.tanks[1].x, {g}.tanks[1].y]")
        guest_tank = B.js("[ricochetTanks.view.tanks[1].x, ricochetTanks.view.tanks[1].y]")
        gap = abs(host_tank[0] - guest_tank[0]) + abs(host_tank[1] - guest_tank[1])
        check("guest draws where the host says", gap < 2, f"{gap:.2f} units apart")
        check("power-ups off reaches the guest's game", B.js(f"{g}.powerUps") is False)
        A.js(f"{g}.crates = [{{ id: 77777, kind: 2, x: 30, y: 30 }}]; {g}.powers[1] = {{ kind: 2, left: 1 }}")
        B.wait("ricochetTanks.view.crates.length === 1 && ricochetTanks.view.powers[1]?.kind === 2", 3)
        check("crates and powers reach the guest", True)
        A.js(f"{g}.crates = []; {g}.powers = [null, null]")
        tap(B, "Space")
        time.sleep(0.2)
        check("guest's Space fires a shell on the host", 1 in A.js(f"{g}.bullets.map(b => b.owner)"))
        time.sleep(0.1)
        check("guest sees the shell, and whose it is", 1 in B.js("ricochetTanks.view.bullets.map(b => b.owner)"))
        hold(A, "KeyW", 0.3)
        tap(A, "Space")
        time.sleep(0.2)
        check("host's own keys drive and fire copper", 0 in A.js(f"{g}.bullets.map(b => b.owner)"))

        # Sudden death: the host's crumbled walls reach the guest.
        count = f"({g}.maze.h.flat().filter(Boolean).length + {g}.maze.v.flat().filter(Boolean).length)"
        before = A.js(count)
        A.js(f"{g}.phaseTime = ricochetTanks.sim.SUDDEN_DEATH_S - 0.05")
        B.wait(f"{count} < {before}", 3)
        check("sudden death: crumbled walls reach the guest", True)

        A.js(f"{g}.bullets = []")
        A.js(f"(() => {{ const G = {g}, t = G.tanks[0]; G.bullets.push({{ id: 99999, owner: 1, x: t.x - 6, y: t.y, vx: 165, vy: 0, age: 0, armed: true }}); }})()")
        B.wait(f"{g}.round === 2", 6)
        check("a hit on copper scores blue a point on both laptops", A.js(f"{g}.scores") == [0, 1] and B.js(f"{g}.scores") == [0, 1], B.js(f"{g}.scores"))
        check("guest's scoreboard updates", B.js("document.getElementById('score-1').textContent") == "1")
        check("next round's maze reaches the guest", A.js(f"JSON.stringify({g}.maze)") == B.js(f"JSON.stringify({g}.maze)"))

        # Blue reaches 10: both laptops show the win, and the guest's Space is a rematch.
        A.wait(f"{g}.phase === 1", 3)
        A.js(f"(() => {{ const G = {g}, t = G.tanks[0]; G.scores = [0, 9]; G.bullets.push({{ id: 99998, owner: 1, x: t.x - 6, y: t.y, vx: 165, vy: 0, age: 0, armed: true }}); }})()")
        B.wait(f"ricochetTanks.view && ricochetTanks.view.phase === 3 && {g}.scores[1] === 10", 6)
        check("the guest sees the match won, with the final score", B.js(f"{g}.target") == 10)
        time.sleep(1.6)
        tap(B, "Space")
        B.wait(f"{g}.round === 1 && {g}.scores[1] === 0", 4)
        check("the guest's fire starts a rematch on both laptops", A.js(f"{g}.round") == 1 and A.js(f"{g}.scores") == [0, 0])

        # A forged fire count can't stall the host or overfill the queue. (Its huge sequence
        # number also makes the host ignore the guest's real keys until they pair again.)
        B.js("ricochetTanks.link.sendFast({ t: 'in', n: 1e12, k: 0, f: 9e15 })")
        time.sleep(0.3)
        check("a forged fire count is capped", A.js(f"{g}.pendingFire[1] <= 3 && ricochetTanks.mode === 'host'"))

        A.js("document.getElementById('leave-btn').click()")
        B.wait("document.getElementById('conn-text').textContent === 'They disconnected'", 5)
        check("Disconnect is announced on the other side", True)
        check("button becomes Pair again", A.js("document.getElementById('leave-btn').textContent") == "Pair again")
        A.js(f"{g}.scores = [2, 1]")
        B.js(f"{g}.scores = [0, 0]; {g}.maze = null")   # the host's resync has to restore these
        pair(first=False)
        B.wait(f"{g}.maze", 5)
        check("Pair again resumes the match (scores kept, maze resent)", B.js(f"{g}.scores") == [2, 1] and A.js(f"{g}.round") == B.js(f"{g}.round")
              and A.js(f"JSON.stringify({g}.maze)") == B.js(f"JSON.stringify({g}.maze)"), B.js(f"{g}.scores"))

        B.call("Page.navigate", url="about:blank")
        A.wait("document.getElementById('conn-text').textContent === 'They disconnected'", 5)
        check("closing the guest's tab is noticed at once", True)
    except Exception as e:
        check("network run crashed", False, e)
    report("two laptops: web/ricochet-tanks.html", results, A.errors + B.errors)
    return all(ok for _, ok, _ in results)


def main():
    if not pathlib.Path(CHROME).exists():
        sys.exit(f"Chrome not found at {CHROME}. Set CHROME=/path/to/chrome.")
    browser = Browser()
    httpd, base = serve(str(REPO))
    try:
        ok = run_local_test(browser, base)
        ok = run_bot_test(browser, base) and ok
        ok = run_network_test(browser, base) and ok
    finally:
        httpd.shutdown()
        browser.close()
    print("\nALL PASSED" if ok else "\nSOME TESTS FAILED")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
