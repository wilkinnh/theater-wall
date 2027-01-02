const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture(home, away, a, b, state = 'in') {
    const side = (id, homeAway, score) => ({team: {id, abbreviation: id}, homeAway, score: String(score)});
    return {
        date: new Date().toISOString(),
        status: {type: {state, completed: state === 'post', shortDetail: "52'"}},
        competitions: [{competitors: [side(away, 'away', b), side(home, 'home', a)]}]
    };
}

async function setup(events) {
    const entries = ['LIV', 'ARS', 'MCI', 'CHE', 'NEW', 'AVL', 'FUL', 'SUN'].map((id, i) => ({
        team: {id, abbreviation: id},
        stats: [
            {name: 'points', value: 40 - i},
            {name: 'gamesPlayed', value: 18},
            {name: 'pointDifferential', value: 0},
            {name: 'pointsFor', value: 20}
        ]
    }));
    const feeds = {table: {children: [{standings: {entries}}]}, scores: {events}};
    const panel = {};
    const window = {
        theaterWallConfig: {get: () => 'sensor.arsenal'},
        homeAssistantClient: {on() {}}, addEventListener() {}
    };
    const timers = new Set();
    const context = vm.createContext({
        window, document: {getElementById: () => panel},
        AbortController, setTimeout, clearTimeout,
        setInterval(fn, ms) {
            assert.equal(ms, 30000);
            timers.add(fn);
            return fn;
        },
        clearInterval: fn => timers.delete(fn),
        fetch: async url => ({
            ok: true, json: async () => url.endsWith('/standings') ? feeds.table : feeds.scores
        })
    });
    for (const file of ['premier-league', 'panels']) {
        vm.runInContext(fs.readFileSync(require.resolve('../js/' + file + '.js'), 'utf8'), context);
    }
    const manager = window.panelManager;
    const render = () => manager.createSportSpecificStats({attributes: {sport: 'soccer', team_abbr: 'ARS'}});
    const flush = () => new Promise(resolve => setImmediate(resolve));
    render();
    await flush();
    const tick = async () => {
        assert.equal(timers.size, 1);
        [...timers][0]();
        await flush();
    };
    return {manager, panel, entries, feeds, timers, tick, render};
}

test('rotates without resetting on sensor updates and stops on switch', async () => {
    const {panel, tick, render, manager, timers} = await setup([
        fixture('LIV', 'ARS', 0, 1), fixture('NEW', 'FUL', 1, 1),
        fixture('SUN', 'AVL', 2, 0, 'post'), fixture('MCI', 'CHE', 0, 0, 'pre')
    ]);
    assert.match(panel.innerHTML, /Live table/);
    await tick();
    assert.match(render(), /Today’s matches/);
    assert.doesNotMatch(panel.innerHTML, /ARS|LIV/);
    assert.match(panel.innerHTML, /NEW.*1–1.*FUL.*52′.*FT.*vs/s);
    await tick();
    assert.match(panel.innerHTML, /Live table/);
    manager.createSportSpecificStats({attributes: {sport: 'unknown'}});
    assert.equal(timers.size, 0);
});

test('recomputes top six from all clubs and reconciles final with games played', async () => {
    const events = [fixture('LIV', 'ARS', 0, 1), fixture('FUL', 'NEW', 2, 0)];
    const {manager, tick, entries} = await setup(events);
    const rows = () => manager.premierLeague.rows;
    assert.equal(rows()[0].name, 'ARS');
    assert.equal(rows()[0].points, 42);
    assert.equal(rows()[3].name, 'FUL'); // level on points with Chelsea, ahead on GD
    await tick();
    assert.equal(rows()[0].points, 42);
    events[0] = fixture('LIV', 'ARS', 1, 1);
    await tick();
    assert.equal(rows()[0].points, 41);
    events[0] = fixture('LIV', 'ARS', 1, 1, 'post');
    await tick();
    assert.equal(rows()[0].points, 41);
    for (const team of entries.slice(0, 2)) {
        team.stats[0].value++;
        team.stats[1].value++;
    }
    await tick();
    assert.equal(rows()[0].points, 41);
});

test('solo match stays on table, stale data is flagged and recovers', async () => {
    const yesterday = fixture('CHE', 'NEW', 0, 1, 'post');
    yesterday.date = new Date(Date.now() - 36 * 3600000).toISOString();
    const {panel, feeds, tick} = await setup([fixture('ARS', 'LIV', 0, 0), yesterday]);
    await tick();
    assert.match(panel.innerHTML, /Live table/);
    feeds.scores = null;
    await tick();
    assert.match(panel.innerHTML, /Updates delayed/);
    feeds.scores = {events: []};
    await tick();
    assert.doesNotMatch(panel.innerHTML, /Updates delayed/);
});

test('a full matchday shows all nine other fixtures and leaves completed results alone', async () => {
    const events = [fixture('ARS', 'LIV', 0, 0, 'post')];
    for (let i = 0; i < 9; i++) events.push(fixture('H' + i, 'A' + i, 2, 1, 'post'));
    const {panel, tick, manager} = await setup(events);
    assert.equal(manager.premierLeague.rows[0].points, 40);
    await tick();
    assert.equal(panel.innerHTML.match(/class="pl-match"/g).length, 9);
    assert.doesNotMatch(panel.innerHTML, /ARS|LIV/);
});

test('repeated HA snapshots keep the mounted panel, clock, and rotation', async () => {
    const {manager, panel, tick, timers, feeds} = await setup([
        fixture('ARS', 'LIV', 1, 0), fixture('CHE', 'FUL', 2, 1)
    ]);
    const league = manager.premierLeague;
    const clock = {textContent: "51'"};
    const score = {textContent: '0'};
    manager.containers.controls = {
        querySelector: () => clock,
        set innerHTML(_) { assert.fail('center panel was replaced'); }
    };
    manager.containers.media = {querySelector: selector => selector === '.team-score' ? score : null};
    manager.containers.sensors = {querySelector: () => null};
    const state = {attributes: {...league.attrs, clock: "52'", team_score: 1}};
    manager.homeAssistant.getEntityState = () => state;
    let html = panel.innerHTML;
    let writes = 0;
    Object.defineProperty(panel, 'innerHTML', {
        get: () => html,
        set: value => { writes++; html = value; }
    });
    for (let i = 0; i < 15; i++) manager.loadEntities();
    manager.displayGameScore({state: 'unavailable', attributes: {}});
    assert.equal(manager.premierLeague, league);
    assert.equal(timers.size, 1);
    assert.equal(clock.textContent, "52'");
    assert.equal(score.textContent, 1);
    assert.equal(writes, 0);
    await tick();
    manager.loadEntities();
    assert.equal(writes, 1);
    assert.match(html, /Today’s matches/);
    let finish;
    feeds.scores = new Promise(resolve => { finish = resolve; });
    const pending = league.refresh();
    manager.loadEntities();
    assert.match(html, /2–1/);
    finish({events: [fixture('CHE', 'FUL', 2, 2)]});
    await pending;
    assert.match(html, /2–2/);
    assert.equal(writes, 2);
});

test('projector rows use compact scores, kickoff times and stoppage time', async () => {
    const live = fixture('NEW', 'FUL', 3, 2);
    live.status.type.shortDetail = "90' + 4'";
    const half = fixture('CHE', 'AVL', 0, 0);
    half.status.type.shortDetail = 'Halftime';
    const {panel, tick} = await setup([live, half, fixture('SUN', 'MCI', 0, 0, 'pre')]);
    await tick();
    assert.doesNotMatch(panel.innerHTML, /<small|<br/);
    assert.match(panel.innerHTML, /3–2.*90\+4′.*0–0.*HT.*vs.*\d{2}:\d{2}/s);
});

function renderProjector(loadLeague) {
    const containers = { 'sensors-container': {}, 'controls-container': {}, 'media-container': {} };
    const window = {
        theaterWallConfig: {get: () => 'sensor.arsenal'},
        homeAssistantClient: {on() {}}, addEventListener() {}
    };
    const context = vm.createContext({
        window, document: {getElementById: id => containers[id], querySelector: () => null},
        AbortController, setTimeout, clearTimeout, setInterval() {}, clearInterval() {},
        fetch: async () => ({ok: false, status: 503})
    });
    vm.runInContext('delete String.prototype.replaceAll', context);
    for (const file of loadLeague ? ['premier-league', 'panels'] : ['panels']) {
        vm.runInContext(fs.readFileSync(require.resolve('../js/' + file + '.js'), 'utf8'), context);
    }
    window.panelManager.displayGameScore({attributes: {
        sport: 'soccer', team_abbr: 'ARS', team_homeaway: 'home', opponent_abbr: 'FUL', clock: "52'"
    }});
    assert.match(containers['sensors-container'].innerHTML, /ARS/);
    assert.match(containers['media-container'].innerHTML, /FUL/);
    assert.match(containers['controls-container'].innerHTML, /52'/);
    return containers['controls-container'].innerHTML;
}

test('all three panels render without String.replaceAll', () => {
    assert.match(renderProjector(true), /premier-league-clock/);
});

test('missing league script falls back to regular soccer stats', () => {
    assert.match(renderProjector(false), /soccer-clock/);
});
