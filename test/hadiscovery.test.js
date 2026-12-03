import {test, describe} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {
    COVER_STATE_TEMPLATE,
    DEVICE_CLASSES,
    NOT_ANNOUNCED,
    discoveryModel,
    resolveVirtualReceivers,
    suggestedArea,
    validDeviceClass,
} from '../lib/hadiscovery.js';
import {Metadata} from '../lib/metadata.js';
import {createLogger} from 'mqtt-interfaces-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const log = createLogger({format: 'journal', level: 'error', write: () => {}});

// one device per type of a real CCU (BidCos-RF, BidCos-Wired, HmIP-RF, VirtualDevices) + their VALUES descriptions
const devices = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'devices.json'), 'utf8'));
const metadata = new Metadata({stateDir: '/nonexistent', seedFile: path.join(here, 'fixtures', 'paramsets.json'), log});
metadata.load();
for (const [iface, list] of Object.entries(devices)) {
    metadata.addDevices(iface, Object.values(list));
}

const names = {};
for (const list of Object.values(devices)) {
    for (const d of Object.values(list)) {
        names[d.ADDRESS] = d.PARENT
            ? `${d.PARENT_TYPE} ${d.PARENT}:${d.ADDRESS.split(':')[1]}`
            : `${d.TYPE} ${d.ADDRESS}`;
    }
}

const ctx = (extra = {}) => ({
    adapterName: 'hm2mqtt',
    name: 'hm',
    jsonPayloads: true,
    devices: metadata.devices,
    description: (iface, address) => metadata.description(iface, address, 'VALUES'),
    channelName: (address) => names[address],
    rooms: (address) => (address.endsWith(':1') ? ['Flur'] : undefined),
    statusTopicFor: (iface, address, datapoint) => `hm/status/${names[address] || address}/${datapoint}`,
    setTopicFor: (iface, address, datapoint) => `hm/set/${names[address] || address}/${datapoint}`,
    interfaces: ['BidCos-RF', 'HmIP-RF'],
    ...extra,
});

const byModel = (blocks, model) => blocks.find((b) => b.device && b.device.mdl === model);
const REQUIRED = {
    switch: ['cmd_t', 'stat_t'],
    light: ['cmd_t', 'stat_t'],
    cover: ['cmd_t', 'pos_t'],
    climate: ['temp_cmd_t', 'temp_stat_t'],
    lock: ['cmd_t', 'stat_t'],
    event: ['stat_t', 'evt_typ'],
    binary_sensor: ['stat_t'],
    sensor: ['stat_t'],
    select: ['cmd_t', 'options'],
    number: ['cmd_t'],
    button: ['cmd_t'],
};

describe('discoveryModel', () => {
    const blocks = discoveryModel(ctx());

    test('every device of the real CCU yields a block with well-formed components', () => {
        const deviceCount = Object.values(devices).reduce(
            (n, l) => n + Object.values(l).filter((d) => !d.PARENT).length,
            0,
        );
        assert.equal(blocks.length, deviceCount + 1); // + bridge
        const ids = new Set();
        let entities = 0;
        for (const b of blocks) {
            assert.ok(b.id && !ids.has(b.id), 'unique block id ' + b.id);
            ids.add(b.id);
            const uniq = new Set();
            for (const [key, c] of Object.entries(b.components)) {
                entities += 1;
                assert.ok(c.p && c.uniq_id && c.name, `${b.id} ${key}: p/uniq_id/name`);
                assert.ok(!uniq.has(c.uniq_id), `${b.id}: duplicate uniq_id ${c.uniq_id}`);
                uniq.add(c.uniq_id);
                assert.ok(REQUIRED[c.p], `${b.id} ${key}: platform ${c.p}`);
                for (const field of REQUIRED[c.p]) {
                    assert.ok(c[field] !== undefined, `${b.id} ${key} (${c.p}): missing ${field}`);
                }
                for (const [f, v] of Object.entries(c)) {
                    if (typeof v === 'string' && v.includes('{{')) {
                        assert.equal(
                            (v.match(/\{\{/g) || []).length,
                            (v.match(/\}\}/g) || []).length,
                            `${b.id} ${key} ${f}: unbalanced template`,
                        );
                        assert.equal(
                            (v.match(/\{%/g) || []).length,
                            (v.match(/%\}/g) || []).length,
                            `${b.id} ${key} ${f}: unbalanced block`,
                        );
                    }
                    if (typeof v === 'string' && /^(hm\/status|hm\/set)/.test(v)) {
                        assert.ok(!v.includes('undefined'), `${b.id} ${key} ${f}: ${v}`);
                        // the templates render the whole topic; entity() must not prefix it again
                        assert.doesNotMatch(v, /^hm\/(status|set)\/hm\//, `${b.id} ${key} ${f}: doubled prefix ${v}`);
                    }
                    if (typeof v === 'string' && f.endsWith('cmd_t')) {
                        assert.match(v, /^hm\/set\//, `${b.id} ${key} ${f}: not a set topic: ${v}`);
                    }
                }
            }
        }
        assert.ok(entities > 500, 'entities: ' + entities);
    });

    test('bridge device: interfaces and counters', () => {
        const bridge = blocks[0];
        assert.equal(bridge.id, 'hm2mqtt_hm');
        assert.equal(bridge.components['iface_BidCos-RF'].stat_t, 'hm/status/interface/BidCos-RF/connected');
        assert.equal(bridge.components['iface_BidCos-RF'].dev_cla, 'connectivity');
        assert.equal(bridge.components['counter_HmIP-RF_rx'].en, false);
    });

    test('HM switch with power meter (HM-ES-PMSw1-Pl)', () => {
        const b = byModel(blocks, 'HM-ES-PMSw1-Pl');
        assert.equal(b.device.via_device, 'hm2mqtt_hm');
        assert.equal(b.device.mf, 'eQ-3');
        assert.equal(b.device.sa, 'Flur');
        assert.equal(b.availabilityMode, 'all');
        assert.equal(b.availability.length, 2);
        assert.match(b.availability[1].t, /:0\/UNREACH$/);
        // the template of an availability entry is `val_tpl`: `avty_tpl` expands to
        // `availability_template`, which Home Assistant's schema for a list entry refuses -
        // and it refuses the whole device payload over it (core 0.15.2)
        assert.equal(b.availability[1].avty_tpl, undefined);
        assert.match(b.availability[1].val_tpl, /offline/);
        assert.equal(b.availability[0].avty_tpl, undefined);
        assert.match(b.availability[0].val_tpl, />= 2/);
        const sw = b.components['1_STATE'];
        assert.equal(sw.p, 'switch');
        assert.equal(sw.pl_on, 'true');
        assert.match(sw.stat_t, /^hm\/status\/[^/]*:1\/STATE$/);
        assert.equal(sw.cmd_t, sw.stat_t.replace(/^hm\/status\//, 'hm/set/'));
        assert.equal(sw.en, undefined);
        const power = b.components['2_POWER'];
        assert.equal(power.p, 'sensor');
        assert.equal(power.dev_cla, 'power');
        assert.equal(power.unit_of_meas, 'W');
        assert.equal(power.en, undefined);
        const energy = b.components['2_ENERGY_COUNTER'];
        assert.equal(energy.stat_cla, 'total_increasing');
        assert.equal(b.components['0_LOWBAT'], undefined); // mains powered
        assert.equal(byModel(blocks, 'HM-Sec-SC').components['0_LOWBAT'].dev_cla, 'battery');
        assert.equal(byModel(blocks, 'HmIP-SRH').components['0_LOW_BAT'].en, undefined);
        assert.equal(b.components['0_RSSI_DEVICE'].en, false);
        assert.equal(b.components['0_RSSI_DEVICE'].ent_cat, 'diagnostic');
        assert.equal(b.components['0_UNREACH'].val_tpl, "{{ 'OFF' if value_json.val else 'ON' }}");
    });

    test('HmIP switch actuator: transmitter state, first receiver primary, others disabled', () => {
        const b = byModel(blocks, 'HmIP-BSM');
        const primary = b.components['4_STATE'];
        assert.equal(primary.p, 'switch');
        assert.match(primary.stat_t, /:3\/STATE$/); // SWITCH_TRANSMITTER
        assert.match(primary.cmd_t, /:4\/STATE$/);
        assert.equal(primary.en, undefined);
        assert.equal(b.components['5_STATE'].en, false);
        assert.equal(b.components['6_STATE'].en, false);
        assert.equal(b.components['3_STATE'], undefined); // consumed by the receiver
        assert.equal(b.components['1_PRESS'].p, 'event');
        assert.deepEqual(b.components['1_PRESS'].evt_typ, ['press_short', 'press_long', 'press_long_release']);
        assert.equal(b.components['7_POWER'].dev_cla, 'power');
    });

    test('dimmers: HM light and HmIP light with transmitter state', () => {
        const hm = byModel(blocks, 'HM-LC-Dim1L-CV').components['1_LEVEL'];
        assert.equal(hm.p, 'light');
        assert.equal(hm.on_cmd_type, 'brightness');
        assert.equal(hm.bri_scl, 100);
        assert.match(hm.bri_cmd_t, /:1\/LEVEL$/);
        assert.match(hm.bri_val_tpl, /\* 100/);
        const bdt = byModel(blocks, 'HmIP-BDT');
        assert.match(bdt.components['4_LEVEL'].stat_t, /:3\/LEVEL$/);
        assert.equal(bdt.components['5_LEVEL'].en, false);
        const combined = byModel(blocks, 'HM-LC-Dim1TPBU-FM');
        assert.equal(combined.components['1_LEVEL'].en, undefined);
        assert.equal(combined.components['2_LEVEL'].en, false); // VIRTUAL_DIMMER
    });

    test('covers: HM blind, HmIP blind with tilt; the state comes from the LEVEL message (#35)', () => {
        const hm = byModel(blocks, 'HM-LC-Bl1-FM').components['1_LEVEL'];
        assert.equal(hm.p, 'cover');
        assert.equal(hm.dev_cla, 'blind');
        assert.equal(hm.pl_stop, 'STOP');
        assert.match(hm.set_pos_tpl, /position \/ 100/);
        assert.equal(hm.tilt_cmd_t, undefined);
        const ip = byModel(blocks, 'HmIP-FBL').components['4_LEVEL'];
        assert.match(ip.pos_t, /:3\/LEVEL$/);
        assert.match(ip.tilt_cmd_t, /:4\/LEVEL_2$/);
        assert.match(ip.tilt_status_t, /:3\/LEVEL_2$/);
        // One topic carries position and state, so no order of messages can leave a closed cover
        // 'open': never a state topic that only says moving/stopped (Home Assistant would take
        // open/closed from the position it happens to have when 'stopped' arrives).
        for (const [cover, level] of [
            [hm, /:1\/LEVEL$/],
            [ip, /:3\/LEVEL$/],
        ]) {
            assert.match(cover.stat_t, level);
            assert.equal(cover.stat_t, cover.pos_t);
            assert.equal(cover.val_tpl, COVER_STATE_TEMPLATE);
            assert.equal(cover.stat_stopped, undefined);
            assert.deepEqual(
                [cover.stat_open, cover.stat_clsd, cover.stat_opening, cover.stat_closing],
                ['open', 'closed', 'opening', 'closing'],
            );
        }
        for (const word of ['hm.working', 'hm.direction', "'opening'", "'closing'", "'closed'", "'open'"]) {
            assert.ok(COVER_STATE_TEMPLATE.includes(word), word);
        }
        assert.doesNotMatch(COVER_STATE_TEMPLATE, /stopped/);
        // a message without the keys (a value read at the start) must not make the template warn
        assert.match(COVER_STATE_TEMPLATE, /hm\.working \| default\(false\)/);
        assert.match(COVER_STATE_TEMPLATE, /hm\.direction \| default\(0\)/);
        assert.match(COVER_STATE_TEMPLATE, /value_json\.hm \| default\(\{\}\)/);
    });

    test('covers without the hm block (mqsh-basic, plain): no state topic, the position says open/closed (#35)', () => {
        for (const extra of [{hmPayload: false}, {jsonPayloads: false}, {jsonPayloads: false, hmPayload: true}]) {
            const other = discoveryModel(ctx(extra));
            for (const cover of [
                byModel(other, 'HM-LC-Bl1-FM').components['1_LEVEL'],
                byModel(other, 'HmIP-FBL').components['4_LEVEL'],
            ]) {
                assert.equal('stat_t' in cover, false);
                assert.equal('val_tpl' in cover, false);
                assert.equal(cover.stat_stopped, undefined);
                assert.match(cover.pos_t, /\/LEVEL$/);
                assert.match(cover.cmd_t, /\/LEVEL$/);
            }
        }
    });

    test('climate: HmIP thermostat and HM radiator thermostat', () => {
        const ip = byModel(blocks, 'HmIP-eTRV-2').components['1_CLIMATE'];
        assert.equal(ip.p, 'climate');
        assert.match(ip.temp_cmd_t, /:1\/SET_POINT_TEMPERATURE$/);
        assert.match(ip.curr_temp_t, /:1\/ACTUAL_TEMPERATURE$/);
        assert.deepEqual(ip.modes, ['auto', 'heat']);
        assert.match(ip.mode_cmd_t, /:1\/CONTROL_MODE$/);
        assert.match(ip.mode_stat_t, /:1\/SET_POINT_MODE$/);
        assert.deepEqual(ip.pr_modes, ['boost']);
        assert.equal(ip.min_temp, 4.5);
        assert.equal(ip.max_temp, 30.5);
        assert.match(ip.act_t, /:1\/LEVEL$/);
        const wth = byModel(blocks, 'HmIP-WTH-2').components['1_CLIMATE'];
        assert.match(wth.curr_hum_t, /:1\/HUMIDITY$/);
        const hm = byModel(blocks, 'HM-CC-RT-DN').components['4_CLIMATE'];
        assert.match(hm.temp_cmd_t, /:4\/SET_TEMPERATURE$/);
        assert.match(hm.mode_cmd_tpl, /AUTO-MODE/);
        assert.deepEqual(hm.pr_modes, ['boost', 'comfort', 'eco']);
        assert.match(hm.act_t, /:4\/VALVE_STATE$/);
        const wall = byModel(blocks, 'HM-TC-IT-WM-W-EU').components['2_CLIMATE'];
        assert.match(wall.curr_hum_t, /:2\/ACTUAL_HUMIDITY$/);
    });

    test('contacts, rotary handles, motion, smoke, lock, keys', () => {
        const sc = byModel(blocks, 'HM-Sec-SC').components['1_STATE'];
        assert.equal(sc.p, 'binary_sensor');
        assert.equal(sc.dev_cla, 'window');
        const swdo = byModel(blocks, 'HMIP-SWDO').components['1_STATE'];
        assert.equal(swdo.dev_cla, 'window');
        const srh = byModel(blocks, 'HmIP-SRH');
        assert.match(srh.components['1_STATE'].val_tpl, /!= 0/);
        assert.equal(srh.components['1_STATE_text'].p, 'sensor');
        const motion = byModel(blocks, 'HM-Sec-MDIR');
        assert.equal(motion.components['1_MOTION'].dev_cla, 'motion');
        assert.equal(motion.components['1_BRIGHTNESS'].p, 'sensor');
        assert.equal(byModel(blocks, 'HM-Sec-SD').components['1_STATE'].dev_cla, 'smoke');
        const lock = byModel(blocks, 'HM-Sec-Key').components['1_STATE'];
        assert.equal(lock.p, 'lock');
        assert.equal(lock.pl_lock, 'false');
        const rc = byModel(blocks, 'HM-RC-4-2');
        assert.equal(rc.components['1_PRESS'].p, 'event');
        assert.match(rc.components['1_PRESS'].stat_t, /:1\/PRESS$/);
        assert.match(rc.components['1_PRESS'].val_tpl, /event_type/);
        assert.equal(byModel(blocks, 'HmIP-DRSI4').components['1_STATE'].dev_cla, 'opening');
    });

    test('generic layer: enums as select/sensor, numbers, disabled by default; --no-ha-generic drops them', () => {
        const trv = byModel(blocks, 'HM-CC-RT-DN');
        const boost = trv.components['4_BOOST_STATE'];
        assert.equal(boost.p, 'sensor');
        assert.equal(boost.unit_of_meas, 'min');
        assert.equal(boost.en, false);
        const wind = byModel(blocks, 'HM-WDS100-C6-O').components['1_WIND_SPEED'];
        assert.equal(wind.dev_cla, 'wind_speed');
        assert.equal(wind.en, undefined);
        const sound = byModel(blocks, 'HmIP-MP3P').components['2_SOUNDFILE'];
        assert.equal(sound.p, 'select');
        assert.ok(sound.options.length > 100);
        assert.match(sound.cmd_tpl, /index\(value\)/);
        const without = discoveryModel(ctx({generic: false}));
        const count = (list) => list.reduce((n, b) => n + Object.keys(b.components).length, 0);
        assert.ok(count(without) < count(blocks) / 2);
        assert.equal(byModel(without, 'HM-CC-RT-DN').components['4_BOOST_STATE'], undefined);
        assert.ok(byModel(without, 'HM-ES-PMSw1-Pl').components['2_POWER']);
    });

    test('ignore filter and plain payload templates', () => {
        const filtered = discoveryModel(ctx({ignored: (iface, ch, dp) => dp.startsWith('RSSI_')}));
        assert.equal(byModel(filtered, 'HM-ES-PMSw1-Pl').components['0_RSSI_DEVICE'], undefined);
        const plain = discoveryModel(ctx({jsonPayloads: false}));
        const sw = byModel(plain, 'HM-ES-PMSw1-Pl').components['1_STATE'];
        assert.doesNotMatch(sw.val_tpl, /value_json/);
        assert.equal(sw.val_tpl.includes("'1', 'true', 'on'"), true);
    });

    test('ACTUAL_TEMPERATURE: diagnostic on channel 0 (the temperature inside an HmIP actuator), a measurement elsewhere', () => {
        // every actuator of the real CCU that reports its internal temperature on the maintenance channel
        const actuators = ['HmIP-BSM', 'HMIP-PSM', 'HmIP-BDT', 'HmIP-FBL', 'HmIP-BSL', 'HmIP-DRSI4', 'HmIP-MOD-OC8'];
        for (const model of actuators) {
            const chip = byModel(blocks, model).components['0_ACTUAL_TEMPERATURE'];
            assert.equal(chip.ent_cat, 'diagnostic', model);
            // nothing else of the entity changes: topic, unique id, classes, enabled by default
            assert.equal(chip.p, 'sensor');
            assert.equal(chip.dev_cla, 'temperature');
            assert.equal(chip.stat_cla, 'measurement');
            assert.equal(chip.unit_of_meas, '°C');
            assert.equal(chip.en, undefined);
            assert.match(chip.uniq_id, /_0_ACTUAL_TEMPERATURE$/);
            assert.match(chip.stat_t, /^hm\/status\/[^/]*:0\/ACTUAL_TEMPERATURE$/);
        }

        // a thermostat's room temperature stays the climate entity's current temperature
        for (const model of ['HmIP-eTRV-2', 'HmIP-WTH-2', 'HmIP-STHD']) {
            const b = byModel(blocks, model);
            assert.match(b.components['1_CLIMATE'].curr_temp_t, /:1\/ACTUAL_TEMPERATURE$/, model);
            assert.equal(b.components['1_CLIMATE'].ent_cat, undefined, model);
            assert.equal(b.components['0_ACTUAL_TEMPERATURE'], undefined, model);
        }

        // a temperature sensor: the same datapoint on channel 0 and on channel 1 of one device
        const temperature = {TYPE: 'FLOAT', UNIT: '°C', OPERATIONS: 5, MIN: -3276.8, MAX: 3276.7, DEFAULT: 0};
        const list = {
            SENSOR: {ADDRESS: 'SENSOR', TYPE: 'HmIP-TEST', CHILDREN: ['SENSOR:0', 'SENSOR:1', 'SENSOR:2']},
            'SENSOR:0': {ADDRESS: 'SENSOR:0', TYPE: 'MAINTENANCE', PARENT: 'SENSOR', PARENT_TYPE: 'HmIP-TEST'},
            'SENSOR:1': {ADDRESS: 'SENSOR:1', TYPE: 'CLIMATE_TRANSCEIVER', PARENT: 'SENSOR', PARENT_TYPE: 'HmIP-TEST'},
            'SENSOR:2': {ADDRESS: 'SENSOR:2', TYPE: 'CLIMATE_TRANSCEIVER', PARENT: 'SENSOR', PARENT_TYPE: 'HmIP-TEST'},
        };
        const sensor = byModel(
            discoveryModel(
                ctx({
                    devices: {'HmIP-RF': list},
                    description: () => ({ACTUAL_TEMPERATURE: temperature}),
                    channelName: (address) => address,
                }),
            ),
            'HmIP-TEST',
        );
        assert.equal(sensor.components['0_ACTUAL_TEMPERATURE'].ent_cat, 'diagnostic');
        for (const key of ['1_ACTUAL_TEMPERATURE', '2_ACTUAL_TEMPERATURE']) {
            const room = sensor.components[key];
            assert.equal(room.p, 'sensor');
            assert.equal('ent_cat' in room, false, key);
            assert.equal(room.dev_cla, 'temperature');
            assert.equal(room.stat_cla, 'measurement');
            assert.equal(room.en, undefined);
        }
    });

    test("suggestedArea: the room the roomed channels share, else the lowest-numbered roomed channel's first (task 28)", () => {
        const chs = (...addresses) => addresses.map((ADDRESS) => ({ADDRESS}));
        const by = (map) => (address) => map[address];
        const three = chs('D:0', 'D:1', 'D:2');
        assert.equal(suggestedArea(by({}), 'D', three), undefined, 'no room anywhere');
        assert.equal(suggestedArea(by({'D:1': []}), 'D', three), undefined, 'empty lists count as no room');
        assert.equal(suggestedArea(by({'D:1': ['Küche']}), 'D', three), 'Küche', 'one channel in one room');
        assert.equal(suggestedArea(by({'D:2': ['Flur']}), 'D', three), 'Flur', 'the maintenance channel needs no room');
        assert.equal(
            suggestedArea(by({'D:1': ['Küche'], 'D:2': ['Flur']}), 'D', three),
            'Küche',
            "different rooms → the lowest-numbered channel's",
        );
        assert.equal(
            suggestedArea(by({'D:1': ['Küche', 'Flur'], 'D:2': ['Flur']}), 'D', three),
            'Flur',
            "a room all roomed channels share wins over the first channel's first room",
        );
        assert.equal(
            suggestedArea(by({D: ['Keller'], 'D:1': ['Küche']}), 'D', three),
            'Keller',
            'a room of the device itself comes first',
        );
    });

    test('the suggested area in the device block, and --no-ha-area', () => {
        // the shared ctx puts every :1 channel into Flur: that is the area of every device with a :1
        assert.equal(byModel(blocks, 'HM-ES-PMSw1-Pl').device.sa, 'Flur');
        const off = discoveryModel(ctx({area: false}));
        assert.equal(byModel(off, 'HM-ES-PMSw1-Pl').device.sa, undefined, 'area off → no suggested_area');
        assert.equal('sa' in byModel(off, 'HM-ES-PMSw1-Pl').device, false, 'the key is left out, not null');
        const none = discoveryModel(ctx({rooms: () => undefined}));
        assert.equal('sa' in byModel(none, 'HM-ES-PMSw1-Pl').device, false, 'no rooms known (no ReGa yet)');
        const two = discoveryModel(ctx({rooms: (address) => (address.endsWith(':1') ? ['Küche'] : ['Flur'])}));
        assert.equal(byModel(two, 'HM-ES-PMSw1-Pl').device.sa, 'Flur', "several rooms → the first roomed address's");
    });

    test('B-8: every announced component carries a device class its platform accepts', () => {
        const wrong = [];
        let classed = 0;
        for (const b of blocks) {
            for (const [key, c] of Object.entries(b.components)) {
                if (c.dev_cla === undefined) {
                    continue;
                }
                classed += 1;
                if (!validDeviceClass(c.p, c.dev_cla)) {
                    wrong.push(`${b.id} ${key}: ${c.p} with ${c.dev_cla}`);
                }
            }
        }
        assert.deepEqual(wrong, []);
        assert.ok(classed > 100, 'the check saw many classed components');
        // the PROCESS enum (HmIP-PS and others): a sensor, so without the binary_sensor class `running`
        const process = blocks.flatMap((b) => Object.entries(b.components).filter(([key]) => key.endsWith('_PROCESS')));
        assert.ok(process.length > 0, 'PROCESS is announced somewhere in the fixture CCU');
        for (const [, c] of process) {
            assert.equal(c.p, 'sensor');
            assert.equal(c.dev_cla, undefined);
        }
        assert.equal(validDeviceClass('sensor', 'running'), false);
        assert.equal(validDeviceClass('binary_sensor', 'running'), true);
        assert.equal(validDeviceClass('switch', 'problem'), false);
        assert.equal(validDeviceClass('light', 'anything'), false, 'platforms without classes accept none');
        assert.ok(DEVICE_CLASSES.number.size < DEVICE_CLASSES.sensor.size, 'number lacks date/enum/timestamp/uptime');
    });

    test('STICKY_UNREACH is not announced, UNREACH is (the maintainer, 2026-10-22)', () => {
        assert.ok(NOT_ANNOUNCED.has('STICKY_UNREACH'));
        let unreach = 0;
        for (const b of blocks) {
            for (const [key, c] of Object.entries(b.components)) {
                assert.equal(key.endsWith('_STICKY_UNREACH'), false, `${b.id} ${key}`);
                if (key === '0_UNREACH') {
                    unreach += 1;
                    assert.equal(c.p, 'binary_sensor');
                    assert.equal(c.dev_cla, 'connectivity');
                }
            }
        }
        assert.ok(unreach > 10, 'UNREACH stays on the maintenance channels');
    });

    test('resolveVirtualReceivers', () => {
        const chs = [
            {index: 3, TYPE: 'SWITCH_TRANSMITTER', role: 'switch_state'},
            {index: 4, TYPE: 'SWITCH_VIRTUAL_RECEIVER', role: 'switch'},
            {index: 5, TYPE: 'SWITCH_VIRTUAL_RECEIVER', role: 'switch'},
            {index: 6, TYPE: 'SWITCH_VIRTUAL_RECEIVER', role: 'switch'},
            {index: 7, TYPE: 'DIMMER_TRANSMITTER', role: 'dimmer_state'},
            {index: 8, TYPE: 'DIMMER_VIRTUAL_RECEIVER', role: 'dimmer'},
        ];
        resolveVirtualReceivers(chs);
        assert.equal(chs[1].stateChannel, chs[0]);
        assert.equal(chs[0].transmitterFor, chs[1]);
        assert.equal(chs[1].secondary, undefined);
        assert.equal(chs[2].secondary, true);
        assert.equal(chs[3].secondary, true);
        assert.equal(chs[5].stateChannel, chs[4]);
    });
});
