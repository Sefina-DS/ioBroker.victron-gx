'use strict';
/*
 * Regressionstest für Issue #43 ("Cell min/max states are rewritten on every single cell update,
 * even when the value is unchanged"): abgeleitete Werte (cells.min/cells.max, overview-Gesamtleistung,
 * info.activePhase) dürfen nur geschrieben werden, wenn sich der Wert gegenüber dem zuletzt
 * geschriebenen geändert hat. Lädt wie test/orphan-sweep-replay.js die ECHTE, kompilierte
 * build/main.js über den @iobroker/adapter-core-Mock-Trick.
 *
 * Manuelles Dev-Tool, NICHT Teil von `npm test` (braucht ein frisches `npm run build`).
 * Aufruf: npm run build && node test/derived-state-dedup-replay.js
 */
const path = require('path');
const EventEmitter = require('events');

const ADAPTER_DIR = path.join(__dirname, '..');
const ioPackage = require(path.join(ADAPTER_DIR, 'io-package.json'));

class MockAdapter extends EventEmitter {
    constructor(options = {}) {
        super();
        this.namespace = 'victron-gx.0';
        this.config = options.config || {};
        this.objects = new Map();
        this.writes = []; // alle setState-Aufrufe in Reihenfolge: { id, val }
        for (const obj of ioPackage.instanceObjects || []) {
            this.objects.set(obj._id, { type: obj.type, common: obj.common || {}, native: obj.native || {} });
        }
        const sink = () => undefined;
        this.log = { info: sink, warn: sink, error: sink, debug: sink, silly: sink };
    }
    async setObjectNotExistsAsync(id, obj) {
        if (!this.objects.has(id)) {
            this.objects.set(id, obj);
        }
        return { id };
    }
    async extendObjectAsync(id, obj) {
        this.objects.set(id, { type: obj.type, common: obj.common || {}, native: obj.native || {} });
        return { id };
    }
    async getObjectAsync(id) {
        return this.objects.get(id) || null;
    }
    async getObjectListAsync() {
        return { rows: [] };
    }
    async delObjectAsync() {}
    setState(id, val) {
        this.writes.push({ id, val: val && typeof val === 'object' && 'val' in val ? val.val : val });
        return Promise.resolve();
    }
    async getStateAsync() {
        return undefined;
    }
    subscribeStates() {}
    sendTo() {}
    setTimeout(fn, ms, ...args) {
        const t = setTimeout(fn, ms, ...args);
        if (t.unref) {
            t.unref();
        }
        return t;
    }
    clearTimeout(t) {
        clearTimeout(t);
    }
    setInterval(fn, ms, ...args) {
        const t = setInterval(fn, ms, ...args);
        if (t.unref) {
            t.unref();
        }
        return t;
    }
    clearInterval(t) {
        clearInterval(t);
    }
}

const acCorePath = require.resolve('@iobroker/adapter-core', { paths: [ADAPTER_DIR] });
require.cache[acCorePath] = {
    id: acCorePath,
    filename: acCorePath,
    loaded: true,
    exports: { Adapter: MockAdapter, EXIT_CODES: {} },
};
const factory = require(path.join(ADAPTER_DIR, 'build', 'main.js'));

function newAdapter() {
    const adapter = factory({ config: {} });
    adapter.emit('ready');
    return adapter;
}

const failures = [];
function check(label, condition) {
    console.log(`  ${condition ? 'OK' : 'FAIL'}: ${label}`);
    if (!condition) {
        failures.push(label);
    }
}
const count = (adapter, id) => adapter.writes.filter(w => w.id === id).length;

const BASE = 'devices.battery.TESTSERIAL';
const CELLS = 18;

function seedCells(adapter, volt) {
    for (let i = 1; i <= CELLS; i++) {
        adapter.cellValueCache.set(`${BASE}.cells.cell${String(i).padStart(2, '0')}`, volt + i * 0.001);
    }
}

async function scenarioCellMinMax() {
    console.log('\n########## Szenario 1: 18 Zellen im Burst, Werte unverändert -> genau 1 Schreibvorgang je Min/Max ##########');
    const adapter = newAdapter();
    adapter.channelReady.add(BASE);
    seedCells(adapter, 3.27);
    for (let i = 0; i < CELLS; i++) {
        await adapter.updateBatteryCellMinMax(BASE);
    }
    check('cells.min nur 1x geschrieben (Burst aus 18 Aufrufen)', count(adapter, `${BASE}.cells.min`) === 1);
    check('cells.max nur 1x geschrieben (Burst aus 18 Aufrufen)', count(adapter, `${BASE}.cells.max`) === 1);
    check('cells.min Wert korrekt (3.271)', adapter.writes.find(w => w.id === `${BASE}.cells.min`).val === 3.271);

    console.log('\n########## Szenario 2: Wert ändert sich -> es wird wieder geschrieben ##########');
    adapter.cellValueCache.set(`${BASE}.cells.cell05`, 3.2);
    await adapter.updateBatteryCellMinMax(BASE);
    check('cells.min nach Änderung 2x geschrieben', count(adapter, `${BASE}.cells.min`) === 2);
    check('cells.min neuer Wert 3.2', adapter.writes.filter(w => w.id === `${BASE}.cells.min`)[1].val === 3.2);
    check('cells.max unverändert, weiterhin nur 1x', count(adapter, `${BASE}.cells.max`) === 1);

    console.log('\n########## Szenario 3: Cache-Invalidierung (nach Orphan-Sweep) -> wird wieder geschrieben ##########');
    adapter.invalidateCachesForPrefix(BASE);
    adapter.channelReady.add(BASE);
    seedCells(adapter, 3.27);
    await adapter.updateBatteryCellMinMax(BASE);
    check('cells.min nach invalidateCachesForPrefix() erneut geschrieben', count(adapter, `${BASE}.cells.min`) === 3);

    console.log('\n########## Szenario 4: gleicher Wert wie vom GX (System.MinCellVoltage-Mapping) -> kein Doppelschreiben ##########');
    const a2 = newAdapter();
    a2.channelReady.add(BASE);
    seedCells(a2, 3.27);
    a2.lastValueCache.set(`${BASE}.cells.min`, 3.271); // so landet der Wert über den Mapping-Pfad im Cache
    a2.lastValueCache.set(`${BASE}.cells.max`, 3.288);
    await a2.updateBatteryCellMinMax(BASE);
    check('cells.min nicht erneut geschrieben, wenn der gemappte GX-Wert schon identisch ist', count(a2, `${BASE}.cells.min`) === 0);
    check('cells.max nicht erneut geschrieben', count(a2, `${BASE}.cells.max`) === 0);
}

async function scenarioActivePhase() {
    console.log('\n########## Szenario 5: info.activePhase nur bei Änderung ##########');
    const adapter = newAdapter();
    const b = 'devices.pvinverter.X';
    adapter.powerValueCache.set(`${b}.Ac.L1.Power`, 100);
    for (let i = 0; i < 10; i++) {
        await adapter.updateActivePhase('pvinverter', b);
    }
    check('activePhase bei 10 identischen Aufrufen nur 1x geschrieben', count(adapter, `${b}.info.activePhase`) === 1);
    adapter.powerValueCache.set(`${b}.Ac.L2.Power`, 50);
    await adapter.updateActivePhase('pvinverter', b);
    check('activePhase nach Wechsel auf "multi" erneut geschrieben', count(adapter, `${b}.info.activePhase`) === 2);
}

(async () => {
    await scenarioCellMinMax();
    await scenarioActivePhase();
    if (failures.length) {
        console.log(`\n${failures.length} Prüfung(en) fehlgeschlagen:`);
        failures.forEach(f => console.log(`  - ${f}`));
        process.exitCode = 1;
    } else {
        console.log('\nAlle Szenarien OK');
    }
    setTimeout(() => process.exit(process.exitCode || 0), 50);
})();
