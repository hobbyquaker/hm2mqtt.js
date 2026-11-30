/**
 * openccu-lite's alarm areas (lib/alarm.js): the refusals as the alarm addon words them, the Home
 * Assistant alarm panel of an area, and the whole adapter against a fake system whose `Alarm`
 * interface refuses as the addon's engine does.
 */

import {test, describe, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import mqtt from 'mqtt';
import {FakeBox} from 'occulite-client/testing';

import {COMMAND_TEMPLATE, HA_STATES, refusal, refusalMessage, stateTemplate} from '../lib/alarm.js';
import {discoveryModel} from '../lib/hadiscovery.js';
import {ADDON_INTERFACE_NAMES, INTERFACE_NAMES, interfaceConfig, probeInterfaces} from '../lib/interfaces.js';
import {channelRole} from '../lib/roles.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const index = path.join(here, '..', 'index.js');

// the area's value channel as the addon describes it (lite-addon-alarm internal/rpciface Params)
const enumOf = (ops, list) => ({
    TYPE: 'ENUM',
    OPERATIONS: ops,
    MIN: 0,
    MAX: list.length - 1,
    DEFAULT: 0,
    VALUE_LIST: list,
});
const flag = {TYPE: 'BOOL', OPERATIONS: 5, MIN: false, MAX: true, DEFAULT: false};
const action = {TYPE: 'ACTION', OPERATIONS: 2, MIN: false, MAX: true, DEFAULT: false};
const AREA = {
    STATE: enumOf(5, ['DISARMED', 'ARMING', 'ARMED_PERIMETER', 'ARMED_FULL', 'ENTRY_DELAY', 'TRIGGERED']),
    ARM: enumOf(2, ['DISARMED', 'PERIMETER', 'FULL']),
    ARM_LEVEL: enumOf(5, ['NONE', 'PERIMETER', 'FULL']),
    ALARM: flag,
    ALARM_KIND: enumOf(5, ['NONE', 'INTRUSION', 'TAMPER', 'PANIC', 'HAZARD']),
    ALARM_SENSOR: {TYPE: 'STRING', OPERATIONS: 5, MIN: '', MAX: '', DEFAULT: ''},
    READY: flag,
    OPEN_SENSORS: {TYPE: 'INTEGER', OPERATIONS: 5, MIN: 0, MAX: 1000, DEFAULT: 0},
    DELAY: {TYPE: 'INTEGER', OPERATIONS: 5, MIN: 0, MAX: 300, DEFAULT: 0, UNIT: 's'},
    PREALARM: flag,
    SILENCE: action,
    ACKNOWLEDGE: action,
    PANIC: action,
};
const areaDevices = [
    {
        ADDRESS: 'area-haus',
        TYPE: 'ALARM-AREA',
        FIRMWARE: '1.2',
        VERSION: 1,
        CHILDREN: ['area-haus:0', 'area-haus:1'],
        PARAMSETS: ['MASTER'],
    },
    {
        ADDRESS: 'area-haus:0',
        PARENT: 'area-haus',
        PARENT_TYPE: 'ALARM-AREA',
        TYPE: 'MAINTENANCE',
        VERSION: 1,
        PARAMSETS: ['VALUES'],
    },
    {
        ADDRESS: 'area-haus:1',
        PARENT: 'area-haus',
        PARENT_TYPE: 'ALARM-AREA',
        TYPE: 'ALARM_AREA',
        VERSION: 1,
        PARAMSETS: ['VALUES'],
    },
];

// the engine's refusals (lite-addon-alarm internal/engine/types.go), as the interface words them
const REFUSED = {
    switch: 'ARM of area-haus: not allowed for this source',
    notReady: 'ARM of area-haus: not ready: Fenster Küche (open), Haustür (open)',
    armed: 'ARM of area-haus: the area is armed at another level: disarm first',
    gone: 'ARM of area-haus: no such area',
};

describe('lib/alarm.js', () => {
    test('refusals: the switch, not ready, the other level, a gone area; anything else is none', () => {
        const fault = (text, code = -6) => Object.assign(new Error('XML-RPC fault: ' + text), {faultCode: code});
        assert.deepEqual(refusal(fault(REFUSED.switch)), {reason: 'switch', text: 'not allowed for this source'});
        assert.deepEqual(refusal({faultCode: -6, message: REFUSED.notReady}), {
            reason: 'not-ready',
            text: 'not ready: Fenster Küche (open), Haustür (open)',
        });
        assert.equal(refusal(fault(REFUSED.armed)).reason, 'armed');
        assert.equal(refusal(fault(REFUSED.gone, -2)).reason, 'unknown-area');
        assert.equal(refusal(fault('area-x', -2)).reason, 'unknown-area');
        assert.equal(refusal(new Error('connect ECONNREFUSED 127.0.0.1:31320')), null);
        assert.equal(refusal(undefined), null);
    });

    test('the warning names the switch and where it is; other refusals the engine reason', () => {
        const off = refusalMessage('ARM', 2, 'Haus', {reason: 'switch', text: 'not allowed for this source'});
        assert.match(off, /^alarm area "Haus": ARM 2 refused - /);
        assert.match(off, /Bereiche → Haus → Scharf\/Unscharf über lite-rpc erlauben$/);
        assert.match(off, /Allow arming and disarming over lite-rpc/);
        assert.equal(
            refusalMessage('SILENCE', true, 'Haus', {reason: 'not-ready', text: 'not ready: Haustür (open)'}),
            'alarm area "Haus": SILENCE refused - not ready: Haustür (open)',
        );
    });

    test('templates: HA states in STATE order, the three commands', () => {
        assert.deepEqual(HA_STATES, ['disarmed', 'arming', 'armed_home', 'armed_away', 'pending', 'triggered']);
        assert.equal(stateTemplate('x'), `{{ ${JSON.stringify(HA_STATES)}[x] }}`);
        assert.match(COMMAND_TEMPLATE, /'DISARM': 0, 'ARM_HOME': 1, 'ARM_AWAY': 2/);
    });

    test('the interface: an addon one, loopback only, not among the CCU interfaces', async () => {
        assert.deepEqual(ADDON_INTERFACE_NAMES, ['Alarm']);
        assert.equal(INTERFACE_NAMES.includes('Alarm'), false);
        assert.equal(interfaceConfig('Alarm', {local: true}).port, 31320);
        assert.equal(interfaceConfig('Alarm', {local: true}).init, true);
        const probed = [];
        const connect = async (host, port) => probed.push(port) > 0;
        assert.deepEqual(await probeInterfaces('127.0.0.1', {names: ['Alarm'], connect}), []);
        assert.deepEqual(await probeInterfaces('127.0.0.1', {names: ['Alarm'], local: true, connect}), ['Alarm']);
        assert.deepEqual(probed, [31320]);
        assert.equal(channelRole('ALARM_AREA', AREA), 'alarm_area');
    });
});

describe('Home Assistant: an area as an alarm panel', () => {
    const list = Object.fromEntries(areaDevices.map((d) => [d.ADDRESS, d]));
    const names = {'area-haus': 'Haus', 'area-haus:1': 'Haus'};
    const ctx = (extra = {}) => ({
        adapterName: 'hm2mqtt',
        name: 'hm',
        jsonPayloads: true,
        devices: {Alarm: list},
        description: (iface, address) =>
            address === 'area-haus:1' ? AREA : address === 'area-haus:0' ? {} : undefined,
        channelName: (address) => names[address],
        rooms: () => undefined,
        statusTopicFor: (iface, address, datapoint) => `hm/status/${names[address] || address}/${datapoint}`,
        setTopicFor: (iface, address, datapoint) => `hm/set/${names[address] || address}/${datapoint}`,
        interfaces: ['Alarm'],
        ...extra,
    });

    test('the panel: state from STATE, commands to ARM, home and away, no code', () => {
        const block = discoveryModel(ctx()).find((b) => b.device && b.device.mdl === 'ALARM-AREA');
        assert.equal(block.device.name, 'Haus');
        assert.equal(block.device.mf, 'openccu-lite');
        assert.equal(block.device.mdl, 'ALARM-AREA');
        const panel = block.components['1_STATE'];
        assert.equal(panel.p, 'alarm_control_panel');
        assert.equal(panel.name, null);
        assert.equal(panel.stat_t, 'hm/status/Haus/STATE');
        assert.equal(panel.val_tpl, stateTemplate('value_json.val | int(0)'));
        assert.equal(panel.cmd_t, 'hm/set/Haus/ARM');
        assert.equal(panel.cmd_tpl, COMMAND_TEMPLATE);
        assert.deepEqual(panel.sup_feat, ['arm_home', 'arm_away']);
        assert.equal(panel.cod_arm_req, false);
        assert.equal(panel.cod_dis_req, false);
        assert.equal(panel.code, undefined);
    });

    test('what the area reports beside the state; silence, acknowledge and panic disabled; no ARM select', () => {
        const c = discoveryModel(ctx()).find((b) => b.device && b.device.mdl === 'ALARM-AREA').components;
        assert.equal(c['1_ALARM'].p, 'binary_sensor');
        assert.equal(c['1_ALARM'].dev_cla, 'safety');
        assert.equal(c['1_ALARM'].en, undefined);
        // named by what they are: Home Assistant puts the area's name in front
        assert.equal(c['1_ALARM'].name, 'Alarm');
        assert.equal(c['1_OPEN_SENSORS'].name, 'Open sensors');
        assert.equal(c['1_PANIC'].name, 'Panic');
        assert.equal(c['1_PREALARM'].p, 'binary_sensor');
        assert.equal(c['1_READY'].p, 'binary_sensor');
        assert.equal(c['1_OPEN_SENSORS'].p, 'sensor');
        assert.equal(c['1_DELAY'].unit_of_meas, 's');
        assert.equal(c['1_DELAY'].dev_cla, 'duration');
        assert.equal(c['1_ALARM_SENSOR'].p, 'sensor');
        assert.deepEqual(c['1_ALARM_KIND'].options, ['none', 'intrusion', 'tamper', 'panic', 'hazard']);
        assert.equal(c['1_ALARM_KIND'].dev_cla, 'enum');
        assert.deepEqual(c['1_ARM_LEVEL'].options, ['none', 'perimeter', 'full']);
        for (const dp of ['SILENCE', 'ACKNOWLEDGE', 'PANIC']) {
            assert.equal(c[`1_${dp}`].p, 'button');
            assert.equal(c[`1_${dp}`].en, false, dp);
            assert.equal(c[`1_${dp}`].cmd_t, `hm/set/Haus/${dp}`);
        }
        assert.equal(c['1_ARM'], undefined);
        // the same without the generic layer: the area's entities are its role's
        const lean = discoveryModel(ctx({generic: false})).find(
            (b) => b.device && b.device.mdl === 'ALARM-AREA',
        ).components;
        assert.deepEqual(Object.keys(lean).sort(), Object.keys(c).sort());
    });
});

/** a fake system whose Alarm interface refuses a write as the addon's engine does */
class FakeAlarm extends FakeBox {
    json(res, status, body) {
        const last = this.calls[this.calls.length - 1];
        if (
            this.refuse &&
            body &&
            body.jsonrpc === '2.0' &&
            last &&
            last.interface === 'Alarm' &&
            last.method === 'setValue'
        ) {
            body = {jsonrpc: '2.0', id: body.id, error: {code: -6, message: this.refuse}};
        }
        return super.json(res, status, body);
    }
}

function freePort() {
    return new Promise((resolve) => {
        const s = net.createServer();
        s.listen(0, '127.0.0.1', () => {
            const {port} = s.address();
            s.close(() => resolve(port));
        });
    });
}

function waitFor(predicate, ms = 15000, what = 'condition') {
    const until = Date.now() + ms;
    return new Promise((resolve, reject) => {
        const check = () => {
            const hit = predicate();
            if (hit) {
                resolve(hit);
            } else if (Date.now() > until) {
                reject(new Error('timeout waiting for ' + what));
            } else {
                setTimeout(check, 50);
            }
        };
        check();
    });
}

describe('openccu-lite with the alarm addon (FakeBox)', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm2mqtt-alarm-'));
    const messages = [];
    let fake;
    let broker;
    let client;
    let child;
    let output = '';
    const last = (topic) => messages.filter((m) => m.topic === topic).pop();

    before(async () => {
        fake = new FakeAlarm({
            token: 'olt_token',
            interfaces: ['HmIP-RF', 'Alarm'],
            devices: {'HmIP-RF': [], Alarm: areaDevices},
            descriptions: {'Alarm.area-haus:1': AREA, 'Alarm.area-haus:0': {}},
            values: {
                'Alarm.area-haus:1.STATE': {value: 0},
                'Alarm.area-haus:1.READY': {value: true},
            },
            meta: {
                revision: 1,
                objects: {'Alarm.area-haus': {name: 'Haus'}, 'Alarm.area-haus:1': {name: 'Haus'}},
                enums: {},
            },
        });
        const url = await fake.start();
        const {Aedes} = await import('aedes');
        const aedes = await Aedes.createBroker();
        const server = net.createServer(aedes.handle);
        const mqttPort = await freePort();
        await new Promise((resolve) => server.listen(mqttPort, '127.0.0.1', resolve));
        broker = {close: () => new Promise((resolve) => server.close(() => aedes.close(resolve)))};
        client = mqtt.connect(`mqtt://127.0.0.1:${mqttPort}`);
        await new Promise((resolve) => client.once('connect', resolve));
        client.subscribe(['hmalarm/#', 'homeassistant/#']);
        client.on('message', (topic, payload) => messages.push({topic, raw: payload.toString()}));
        // the default --interfaces names no Alarm: the addon's interface is followed all the same
        const args = ['-a', '127.0.0.1', '--backend', 'openccu-lite', '--meta-url', url, '--meta-token', 'olt_token'];
        args.push('-u', `mqtt://127.0.0.1:${mqttPort}`, '-n', 'hmalarm', '--duty-cycle-interval', '0');
        args.push('--state-dir', stateDir, '-v', 'debug');
        child = spawn(process.execPath, [index, ...args], {
            env: {...process.env, HM2MQTT_LOG_FORMAT: 'text', NO_COLOR: '1'},
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout.on('data', (d) => (output += d));
        child.stderr.on('data', (d) => (output += d));
    });

    after(async () => {
        if (child && child.exitCode === null) {
            const exited = new Promise((resolve) => child.once('exit', resolve));
            child.kill('SIGTERM');
            await exited;
        }
        client?.end(true);
        await broker?.close();
        await fake?.stop();
    });

    test(
        'the panel is announced; HA commands arm; a refusal warns and the state goes out again',
        {timeout: 40000},
        async () => {
            await waitFor(() => last('hmalarm/status/Haus/STATE'), 20000, 'the STATE topic').catch((err) => {
                throw new Error(err.message + '\n' + output);
            });
            assert.match(output, /interfaces: HmIP-RF, Alarm\n/);
            assert.doesNotMatch(output, /duplicate channel names/);
            const discovery = await waitFor(
                () =>
                    messages
                        .filter((m) => m.topic.startsWith('homeassistant/') && m.raw.includes('alarm_control_panel'))
                        .pop(),
                20000,
                'the discovery',
            ).catch((err) => {
                throw new Error(err.message + '\n' + output);
            });
            const panel = Object.values(JSON.parse(discovery.raw).cmps).find((c) => c.p === 'alarm_control_panel');
            assert.equal(panel.stat_t, 'hmalarm/status/Haus/STATE');
            assert.equal(panel.cmd_t, 'hmalarm/set/Haus/ARM');

            // what Home Assistant sends after its command template: arm_away = ARM 2
            client.publish(panel.cmd_t, '2');
            await waitFor(() => fake.calls.find((c) => c.method === 'setValue'), 10000, 'setValue');
            assert.deepEqual(fake.calls.find((c) => c.method === 'setValue').params, ['area-haus:1', 'ARM', 2]);

            // the area's switch is off: a warning naming it, the state again
            fake.refuse = REFUSED.switch;
            const states = () => messages.filter((m) => m.topic === 'hmalarm/status/Haus/STATE').length;
            const before = states();
            await new Promise((resolve) => setTimeout(resolve, 600)); // past the set throttle
            client.publish(panel.cmd_t, '0');
            await waitFor(
                () => /Bereiche → Haus → Scharf\/Unscharf über lite-rpc erlauben/.test(output),
                10000,
                'the warning',
            );
            assert.match(output, /alarm area "Haus": ARM 0 refused - the area does not let lite-rpc clients/);
            await waitFor(() => states() > before, 5000, 'the state again');
            assert.equal(JSON.parse(last('hmalarm/status/Haus/STATE').raw).val, 0);

            // not ready: the sensors in the way
            fake.refuse = REFUSED.notReady;
            await new Promise((resolve) => setTimeout(resolve, 600));
            client.publish(panel.cmd_t, '1');
            await waitFor(() => /ARM 1 refused - not ready: Fenster Küche \(open\)/.test(output), 10000, 'not ready');
            assert.doesNotMatch(output, /set hmalarm\/set\/Haus\/ARM failed/);
        },
    );
});
