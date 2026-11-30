#!/usr/bin/env node

/**
 * hm2mqtt — Homematic CCU to MQTT. A drop-in replacement for the node-red-contrib-ccu
 * `ccu-mqtt` flow on mqtt-interfaces-core; see ROADMAP.md for the decisions (H-n).
 */

import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
    createAdapter,
    createLogger,
    runDiscovery,
    autoAddress,
    StatusTracker,
    devicePayload as coreDevicePayload,
} from 'mqtt-interfaces-core';
import {Rega} from 'homematic-rega';
import mqtt from 'mqtt';
import config from './config.js';
import pkg from './package.json' with {type: 'json'};
import {handle as handleInstall} from './lib/install.js';
import {
    parseInterfaces,
    probeInterfaces,
    watchInterfaces,
    interfaceConfig,
    detectLocal,
    isLocalHost,
    regaPort,
    INTERFACE_NAMES,
    ADDON_INTERFACE_NAMES,
    ALL_INTERFACE_NAMES,
} from './lib/interfaces.js';
import {ALARM_INTERFACE, AREA_CHANNEL_TYPE, refusal as alarmRefusal, refusalMessage} from './lib/alarm.js';
import {RpcServers, RpcConnection} from './lib/rpc.js';
import {backoffConnect} from './lib/broker.js';
import {Metadata} from './lib/metadata.js';
import {ValueStore, hmBlock, isEvent} from './lib/values.js';
import {RegaSync} from './lib/rega.js';
import {
    LiteHub,
    LiteNames,
    chooseBackend,
    pairAndStore,
    remoteAuth,
    remoteSetup,
    remoteTrust,
    systemAuth,
    watchForLite,
} from './lib/lite.js';
import {probe} from 'occulite-client/node';
import {castValue, isWriteable} from './lib/cast.js';
import {
    sanitizeName,
    resolveSet,
    resolveParamset,
    plainValue,
    compileTemplate,
    subscribePattern,
    templateRemainder,
    ItemIndex,
} from './lib/topics.js';
import {compileIgnore} from './lib/roles.js';
import {normalizeOverrides} from './lib/hadiscovery.js';
import {HaRecord, recordedDiscovery} from './lib/harecord.js';
import {discoveryHint} from './lib/discovery.js';

/*
 * finding the CCU (core B-2): --discover prints what answers the eQ-3 broadcast probe,
 * --ccu-address auto uses it when exactly one CCU answers — its dns name if it has one, so a
 * new dhcp lease does not break the config. This runs before the installer on purpose:
 * `--install -a auto` then writes what was found, instead of leaving every service start to
 * scan the network and fail when the CCU is briefly away. The adapter's logger does not exist
 * yet, so discovery gets its own.
 */
if (config.discover || config.ccuAddress === 'auto') {
    const discoveryLog = createLogger({envPrefix: config.$envPrefix || 'HM2MQTT', level: config.verbosity});
    const hint = discoveryHint({tls: config.ccuTls});
    if (config.discover) {
        await runDiscovery({hint, config, log: discoveryLog}); // prints and exits
    }
    try {
        config.ccuAddress = await autoAddress(hint, {config, log: discoveryLog});
    } catch (err) {
        // no CCU or several: a wrong guess would bridge the wrong house
        discoveryLog.error('--ccu-address auto:', err.message);
        process.exit(1);
    }
}

handleInstall(config);

const COUNTER_INTERVAL_MS = 30000;
const VALUES_SAVE_MS = 300000;
const SET_THROTTLE_MS = 500;
const DEVICES_WAIT_MS = 10000;
const STOP_TIMEOUT_MS = 1500;
const RESOLVE_RETRY_MS = 10000;
/** how often an unreachable box is probed for the metadata api again (H-47) */
// HM2MQTT_REDETECT_MS: for the tests only
const REDETECT_MS = Number(process.env.HM2MQTT_REDETECT_MS) || 60000;
/** how long the local-mode probe waits for the interface processes on a loopback address (B-1) */
const LOCAL_WAIT_MS = 120000;

const here = path.dirname(fileURLToPath(import.meta.url));
/** the configured CCU address (the `ccu` field of every payload); connections use the resolved ip */
const host = config.ccuAddress;
let ccuIp = host;

/** Resolves the CCU once (this host's resolver proved flaky under parallel lookups); retries forever. */
async function resolveCcu() {
    for (;;) {
        try {
            const {address} = await dns.lookup(host, {family: 4});
            if (address !== host) {
                log.info('ccu', host, 'resolves to', address);
            }
            return address;
        } catch (err) {
            log.warn('cannot resolve', host, '(' + err.message + ') - retrying in', RESOLVE_RETRY_MS / 1000, 's');
            await new Promise((resolve) => setTimeout(resolve, RESOLVE_RETRY_MS));
        }
    }
}

function firstIp() {
    for (const list of Object.values(os.networkInterfaces())) {
        for (const addr of list) {
            if (addr.family === 'IPv4' && !addr.internal) {
                return addr.address;
            }
        }
    }
    return '0.0.0.0';
}

/*
 * state
 */

// the option's default is $STATE_DIRECTORY only, so --install does not freeze this fallback into the env file
config.stateDir = config.stateDir || path.join(os.homedir(), '.hm2mqtt');
try {
    fs.mkdirSync(config.stateDir, {recursive: true});
} catch (error) {
    // a home directory that does not exist or a read-only filesystem: say which path and what to
    // set, instead of an ENOENT stack trace from deep in node:fs
    console.error(`error: cannot create the state directory ${config.stateDir}: ${error.message}`);
    console.error('set --state-dir (HM2MQTT_STATE_DIR) to a writable path');
    process.exit(1);
}

let nameFile = {};
if (config.nameFile) {
    nameFile = JSON.parse(fs.readFileSync(path.resolve(config.nameFile), 'utf8'));
}

/*
 * Home Assistant: Homematic channels as devices (task 32) - the model, the per-device and
 * per-channel overrides, and whether the core builds child devices (`cdevs`) at all
 */
const haOverrides = config.haOverrides
    ? normalizeOverrides(JSON.parse(fs.readFileSync(path.resolve(config.haOverrides), 'utf8')))
    : {};
const coreChildDevices = Boolean(
    coreDevicePayload({pkg, name: 'probe', components: {}, children: [{id: 'c', name: 'c', components: {}}]}).payload
        .cdevs,
);
const haRecord = new HaRecord({stateDir: config.stateDir, log: {warn: (...a) => console.error(...a)}}).load();

/*
 * payload format (node-red-contrib-ccu's mqsh-extended / mqsh-basic / plain)
 */
let payloadFormat = config.payload;
if (config.hmPayload === false && payloadFormat === 'mqsh-extended') {
    payloadFormat = 'mqsh-basic';
}
if (!config.jsonPayloads) {
    payloadFormat = 'plain';
}
config.jsonPayloads = payloadFormat !== 'plain';
const withHm = payloadFormat === 'mqsh-extended';
/** the value as published: plain format uses node-red's 0/1 for booleans */
const outValue = (value) => (payloadFormat === 'plain' ? plainValue(value) : value);

const ignored = compileIgnore(config.ignore);

/*
 * Topics are rendered from templates, whole. `${prefix}` is the instance name, so the defaults
 * produce exactly the topics hm2mqtt has always used; anything else is the user's choice, and what
 * is subscribed follows from the literal part of the set templates.
 */
const topicFields = {prefix: config.name};
const renderStatus = compileTemplate(config.topicStatus);
const renderSet = compileTemplate(config.topicSet);
const renderSysvarStatus = compileTemplate(config.topicSysvarStatus);
const renderSysvarSet = compileTemplate(config.topicSysvarSet);
const renderProgramStatus = compileTemplate(config.topicProgramStatus);
const renderProgramSet = compileTemplate(config.topicProgramSet);
/** the literal part of the status template - what every rendered status topic starts with */
const statusLiteral = subscribePattern(config.topicStatus, topicFields).replace(/#$/, '');
/** what the plain mirror tree calls an item: the status topic without the template's literal head */
const plainItem = (topic) => {
    const remainder = templateRemainder(config.topicStatus, topic, topicFields);
    return remainder === null || remainder === '' ? topic : remainder;
};
/** the set subscriptions that leave `<name>/set/` and therefore need a listen pattern */
const listenPatterns = [...new Set([config.topicSet, config.topicSysvarSet, config.topicProgramSet])]
    .map((template) => subscribePattern(template, topicFields))
    .filter((pattern) => !pattern.startsWith(`${config.name}/set/`));
const adapter = createAdapter({
    pkg,
    config,
    deviceLabel: 'ccu',
    discovery: () =>
        haDiscovery({
            adapterName: pkg.name,
            name: config.name,
            jsonPayloads: config.jsonPayloads,
            hmPayload: withHm,
            generic: config.haGeneric,
            area: config.haArea,
            devices: metadata.devices,
            description: (iface, address) => metadata.description(iface, address, 'VALUES'),
            channelName,
            rooms: (address) => (regaSync ? regaSync.rooms(address) : undefined),
            statusTopicFor: (iface, address, datapoint) =>
                renderStatus({...values.fields(iface, address, datapoint), ...topicFields}).name,
            setTopicFor: (iface, address, datapoint) =>
                renderSet({...values.fields(iface, address, datapoint), ...topicFields}).name,
            ignored,
            interfaces: enabled,
            channelDevices: config.haChannelDevices,
            overrides: haOverrides,
            childDevices: coreChildDevices,
        }),
    info: () => ({
        ccu: host,
        interfaces: enabled,
        devices: metadata.count(),
        rega: Boolean(regaSync),
        names: regaSync ? regaSync.label : 'addresses',
        payload: payloadFormat,
    }),
    /*
     * Set topics are configurable, and the core owns `<name>/set/#`: it intercepts that namespace
     * before the listen list and returns whether or not `onSet` is defined. So a template that
     * stays under `<name>/set/` has to be served through onSet, and only one that moves elsewhere
     * needs a listen pattern. onSet is handed the whole topic as its third argument, which is what
     * the index is keyed by.
     */
    onSet: (parts, value, topic) => handleSetTopic(topic, value),
    listen: Object.fromEntries(listenPatterns.map((pattern) => [pattern, handleSetTopic])),
    subscriptions: {
        'paramset/#': handleParamset,
        ...(config.rpcTopics ? {'rpc/+/+/+': handleRpc} : {}),
    },
    onMqttConnect: () => republishTopics(),
    onShutdown: shutdown,
    // retries with backoff and a quiet log for an unreachable broker (B-11, B-3)
    mqttConnect: backoffConnect({
        connect: mqtt.connect,
        log: () => adapter.log,
        stopping: () => adapter.shuttingDown,
    }),
});
const {log, pubStatus} = adapter;
haRecord.log = log;

/** the core's discovery(): the blocks, after the configs the last run published and this one does not are cleared */
function haDiscovery(ctx) {
    return recordedDiscovery({ctx, record: haRecord, prefix: config.haPrefix, publish: adapter.publish});
}

if (config.haDiscovery) {
    const wantsChildren =
        config.haChannelDevices === 'children' ||
        Object.values(haOverrides).some(
            (entry) =>
                entry.split === 'children' || Object.values(entry.channels || {}).some((c) => c.device === 'child'),
        );
    if (wantsChildren && coreChildDevices) {
        log.info('Homematic channels as child devices need Home Assistant 2026.11 or newer');
    } else if (wantsChildren) {
        log.warn(
            'child devices are not supported by this build (mqtt-interfaces-core) - those channels stay on their device',
        );
    }
}

/*
 * --pair: pair with an openccu-lite system and exit. The credential (token and the certificate's
 * fingerprint) goes into the state directory, where the service started afterwards finds it.
 */
if (config.pair !== undefined) {
    const target = config.pair || config.metaUrl || config.ccuAddress;
    if (!target) {
        log.error('--pair needs a url, e.g. --pair https://192.168.1.20');
        process.exit(1);
    }
    const found = await probe(target, {timeout: 10000});
    if (found.kind !== 'openccu-lite') {
        log.error(
            '--pair:',
            target,
            found.reachable ? 'is not an openccu-lite system' : `does not answer (${found.reason})`,
        );
        process.exit(1);
    }
    try {
        await pairAndStore({
            url: found.url,
            stateDir: config.stateDir,
            log: log,
            appVersion: pkg.version,
            instance: os.hostname(),
            administer: config.rpcTopics,
        });
        process.exit(0);
    } catch (err) {
        log.error('pairing failed:', err.message);
        process.exit(1);
    }
}

for (const warning of config.$warnings || []) {
    log.warn(warning);
}
if (config.topicStatus === config.topicSet) {
    log.warn('--topic-status and --topic-set are identical: every own publication would come back as a set');
}
for (const pattern of listenPatterns) {
    const literal = pattern.replace(/#$/, '');
    if (statusLiteral.startsWith(literal)) {
        log.warn(
            `the set subscription ${pattern} also matches the status topics under ${statusLiteral} - own publications there are ignored`,
        );
    }
}

const metadata = new Metadata({stateDir: config.stateDir, seedFile: path.join(here, 'paramsets.json'), log});
metadata.load();

/*
 * What the address is (H-46): openccu-lite answers `GET /api/meta/v1/version`, a CCU does not.
 * On openccu-lite itself the interface processes are talked to over the loopback as on a CCU and
 * the names come from the metadata API with the system's local token; an openccu-lite elsewhere
 * is connected through its API (occulite-client): no callback server, no init. A configuration
 * moved between a CCU and an openccu-lite keeps working untouched.
 */
const metaUrl = config.metaUrl || `${config.ccuTls ? 'https' : 'http'}://${host}`;
const choice = await chooseBackend({backend: config.backend, url: metaUrl, loopback: isLocalHost(host)});
/** an openccu-lite elsewhere: everything through occulite-client */
const remote = choice.kind === 'remote';

/*
 * Running on the CCU itself, the interface processes are on loopback and the familiar
 * 2000/2001/2010/9292/8181 are only lighttpd proxies in front of them: an extra hop, XML over HTTP
 * for BidCos, and the CCU's authentication - all for nothing. --local/--no-local decides; by
 * default we probe, because node-red-contrib-ccu's config-file check stopped working on current
 * firmware (see lib/interfaces.js).
 */
// an explicit --ccu-tls is a tunnel or a proxy by definition - local mode would silently drop the
// TLS and the ports the user asked for, so it is never probed into, only chosen with --local
// on a loopback address where nothing answers yet the interface processes may still be starting
// (a boot, openccu-lite's early start): wait for them up to two minutes before deciding (B-1)
const localMode = remote
    ? false
    : config.local === undefined
      ? !config.ccuTls &&
        (await detectLocal(host, {
            waitMs: LOCAL_WAIT_MS,
            onWait: () => log.info('no interface process answers on', host, 'yet - waiting for them'),
        }))
      : Boolean(config.local);
if (localMode) {
    // openccu-lite has no ReGaHSS: its 8183 is occulited's (B-9)
    log.info(
        'local mode: BidCos over binrpc (32001/32000), hmipserver on 32010' +
            (choice.kind === 'on-system' ? '' : ', ReGa on 8183'),
    );
}

let regaSync = null;
/** probing an address that did not answer at start */
let redetect = null;
/** the connection to a remote openccu-lite (devices, values and names) */
let hub = null;
/** on openccu-lite itself: the names-only connection */
let namesHub = null;

function createRega() {
    const rega = new Rega({
        host: ccuIp,
        port: regaPort({tls: config.ccuTls, local: localMode}),
        tls: config.ccuTls && !localMode,
        insecure: config.ccuInsecure,
        username: config.ccuUsername,
        password: config.ccuPassword,
        timeZone: config.ccuTimezone,
    });
    return new RegaSync({rega, host, metadata, stateDir: config.stateDir, nameFile, log});
}

if (remote) {
    const setup = remoteSetup({
        metaToken: config.metaToken,
        metaUrl: config.metaUrl,
        stateDir: config.stateDir,
        fallbackUrl: choice.url,
    });
    const {url} = setup;
    let {credential} = setup;
    log.info('openccu-lite on', host + ': connecting through its API (' + url + ')');
    if (!credential && config.pairOnStart) {
        try {
            credential = await pairAndStore({
                url,
                stateDir: config.stateDir,
                log,
                appVersion: pkg.version,
                instance: os.hostname(),
                administer: config.rpcTopics,
            });
        } catch (err) {
            log.error('pairing failed:', err.message);
            process.exit(1);
        }
    }
    if (!credential) {
        log.error(
            'openccu-lite on',
            host,
            'needs a credential: pair once with `hm2mqtt --pair',
            url + '` (or start with --pair-on-start), or set --meta-token',
        );
        process.exit(1);
    }
    for (const option of ['listenAddress', 'initAddress']) {
        if (config[option]) {
            log.info(
                'openccu-lite sends the events over its API: --' +
                    option.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()),
                'is not used',
            );
        }
    }
    hub = new LiteHub({
        url,
        // read at every attempt: a pairing made while this runs is picked up
        auth: remoteAuth({metaToken: config.metaToken, stateDir: config.stateDir}),
        trust: remoteTrust({fingerprint256: credential.fingerprint256, url, insecure: config.ccuInsecure}),
        log,
    });
} else if (choice.kind === 'on-system' && config.rega) {
    log.info('openccu-lite: names, rooms and functions from the metadata api');
    namesHub = new LiteHub({
        url: metaUrl,
        auth: systemAuth({metaToken: config.metaToken}),
        trust: remoteTrust({url: metaUrl, insecure: config.ccuInsecure}),
        namesOnly: true,
        log,
    });
} else if (choice.redetect) {
    log.debug('nothing answers on', metaUrl, '(' + choice.reason + ') - using the CCU connection');
}

if (config.rega) {
    regaSync =
        hub || namesHub
            ? new LiteNames({hub: hub || namesHub, metadata, stateDir: config.stateDir, nameFile, log})
            : createRega();
    regaSync.load();
}

const channelName = (address) => (regaSync ? regaSync.channelName(address) : nameFile[address]);

const values = new ValueStore({
    host,
    context: {
        device: (iface, address) => metadata.device(iface, address),
        valueDescription: (iface, address, datapoint) => metadata.valueDescription(iface, address, datapoint),
        channelName,
        rooms: (address) => (regaSync ? regaSync.rooms(address) : undefined),
        functions: (address) => (regaSync ? regaSync.functions(address) : undefined),
    },
    stateDir: config.stateDir,
    log,
});
values.load();

/** full set topic -> what to write; rebuilt whenever names or devices change */
const topicIndex = new ItemIndex();

/*
 * Publishing is ours rather than the core's pubStatus, because that one owns the topic
 * (`<name>/status/<item>`) and here the topic is configurable. The tracker is the core's, so the
 * payload shapes, change detection and the retained cache behave exactly as before.
 */
const status = new StatusTracker({json: config.jsonPayloads});
function publishTopic(topic, value, {retain = true, extra, ts, lc} = {}) {
    const {payload} = status.update(topic, value, {retain, extra, ts, lc});
    adapter.publish(topic, payload, {retain});
}
let indexTimer = null;

let enabled = [];
/** --interfaces auto: the interfaces the start probe missed, probed on until they answer (B-1) */
let interfaceWatch = null;
const connections = {};
let servers = null;
let regaOk = false;
const timers = [];
const warnedNames = new Set();
const publishedCounters = {};
let fetchChain = Promise.resolve();

/*
 * publishing
 */

function itemOf(name) {
    const {name: item, changed} = sanitizeName(name);
    if (changed && !warnedNames.has(name)) {
        warnedNames.add(name);
        log.warn('name', JSON.stringify(name), 'is not usable as topic, publishing as', JSON.stringify(item));
    }
    return item;
}

function rendered(render, fields, label) {
    // every template may use ${prefix}
    const {name: item, changed} = render({...fields, ...topicFields});
    if (changed && !warnedNames.has(label)) {
        warnedNames.add(label);
        log.warn('topic of', label, 'rendered with replacements as', JSON.stringify(item));
    }
    return item;
}

/**
 * Rebuilds the reverse map item → target for set topics: every VALUES parameter of every known
 * channel rendered with the item template (plus its address form), variables and programs.
 */
function rebuildIndex() {
    indexTimer = null;
    topicIndex.clear('datapoint');
    topicIndex.collisions.clear();
    for (const iface of Object.keys(metadata.devices)) {
        for (const [address, device] of Object.entries(metadata.devices[iface])) {
            if (!device.PARENT) {
                continue;
            }
            const description = metadata.description(iface, address, 'VALUES');
            if (!description) {
                continue;
            }
            for (const datapoint of Object.keys(description)) {
                const target = {kind: 'datapoint', address, datapoint};
                const fields = {...values.fields(iface, address, datapoint), ...topicFields};
                topicIndex.add(renderSet(fields).name, target);
                // the address form stays addressable whatever the template says
                topicIndex.add(`${config.name}/set/${address}/${datapoint}`, target);
            }
        }
    }
    if (topicIndex.collisions.size > 0) {
        const list = [...topicIndex.collisions.keys()];
        log.warn(
            'items shared by several channels (the first one wins on set):',
            list.slice(0, 10).join(', '),
            list.length > 10 ? `… ${list.length - 10} more` : '',
        );
    }
    log.debug('topic index rebuilt:', topicIndex.size, 'topics');
    adapter.markDiscoveryDirty();
    adapter.publishDiscovery();
}

function scheduleIndex() {
    if (indexTimer) {
        return;
    }
    indexTimer = setTimeout(rebuildIndex, 2000);
    indexTimer.unref();
}

function publishPlain(item, value, retain) {
    if (config.plainTree) {
        adapter.publish(adapter.topic(config.plainTree, item), plainValue(value), {retain});
    }
}

function publishMessage(message, {retain = true} = {}) {
    const topic = rendered(renderStatus, message, message.datapointName);
    const extra = withHm ? {hm: hmBlock(message)} : undefined;
    publishTopic(topic, outValue(message.value), {retain, extra, ts: message.ts, lc: message.lc});
    publishPlain(plainItem(topic), message.value, retain);
}

function publishRega(message) {
    const program = message.type === 'PROGRAM';
    const label = `${message.type} ${message.name}`;
    const topic = rendered(program ? renderProgramStatus : renderSysvarStatus, message, label);
    const setTopic = rendered(program ? renderProgramSet : renderSysvarSet, message, label);
    topicIndex.add(setTopic, {kind: program ? 'program' : 'sysvar', name: message.name});
    const extra = withHm ? {hm: hmBlock(message)} : undefined;
    publishTopic(topic, outValue(message.value), {retain: true, extra, ts: message.ts, lc: message.lc});
    publishPlain(plainItem(topic), message.value, true);
}

/** Every configurable topic we published, again - the core does this only for its own items. */
function republishTopics() {
    for (const topic of status.state.keys()) {
        if (status.isRetained(topic)) {
            adapter.publish(topic, status.payload(topic), {retain: true});
        }
    }
}

function publishItem(item, value, {retain = true} = {}) {
    pubStatus(item, outValue(value), {retain});
    publishPlain(item, value, retain);
}

function updateConnected() {
    const all = enabled.every((iface) => connections[iface] && connections[iface].connected) && (!regaSync || regaOk);
    adapter.setDeviceConnected(all);
}

function publishCounters() {
    if (!config.publishCounters) {
        return;
    }
    for (const iface of enabled) {
        const conn = connections[iface];
        for (const dir of ['rx', 'tx']) {
            const key = `${iface}/${dir}`;
            const value = conn ? conn.counters[dir] : 0;
            if (publishedCounters[key] !== value) {
                publishedCounters[key] = value;
                publishItem(`counter/${key}`, value);
            }
        }
    }
}

async function pollDutyCycle() {
    for (const iface of enabled) {
        const conn = connections[iface];
        if (!conn || !conn.connected || !interfaceConfig(iface, config).dutyCycle) {
            continue;
        }
        try {
            const list = await conn.methodCall('listBidcosInterfaces', []);
            if (!Array.isArray(list)) {
                continue;
            }
            for (const entry of list) {
                if (!entry || typeof entry.ADDRESS !== 'string') {
                    continue;
                }
                const item = itemOf(entry.ADDRESS);
                if (typeof entry.DUTY_CYCLE === 'number') {
                    publishItem(`${item}/DUTY_CYCLE`, entry.DUTY_CYCLE);
                }
                if (typeof entry.CARRIER_SENSE_LEVEL === 'number') {
                    publishItem(`${item}/CARRIER_SENSE_LEVEL`, entry.CARRIER_SENSE_LEVEL);
                }
                if (typeof entry.CONNECTED === 'boolean') {
                    publishItem(`${item}/CONNECTED`, entry.CONNECTED);
                }
            }
        } catch (err) {
            log.debug('rpc', iface, 'listBidcosInterfaces failed:', err.message);
        }
    }
}

/*
 * incoming: set / paramset / rpc
 */

const lookup = {
    channelAddress: (name, devices = false) => {
        if (regaSync) {
            return regaSync.channelAddress(name, devices);
        }
        const address = Object.entries(nameFile).find(([, n]) => n === name)?.[0] || name;
        if (!metadata.findIface(address)) {
            return undefined;
        }
        return devices || address.includes(':') ? address : undefined;
    },
    isSysvar: (name) => Boolean(regaSync && regaSync.hasVariable(name)),
    isProgram: (name) => Boolean(regaSync && regaSync.hasProgram(name)),
};

const setTimers = new Map();

/** node-red-contrib-ccu's setValue throttle: one call per datapoint per 500 ms, the last value wins. */
function throttled(id, fn) {
    const pending = setTimers.get(id);
    if (pending) {
        if (pending.deferred) {
            pending.deferred.resolve();
        }
        return new Promise((resolve, reject) => {
            pending.deferred = {fn, resolve, reject};
        });
    }
    const entry = {deferred: null};
    entry.timer = setTimeout(() => {
        setTimers.delete(id);
        if (entry.deferred) {
            const {fn: deferredFn, resolve, reject} = entry.deferred;
            log.debug('deferred set', id);
            deferredFn().then(resolve, reject);
        }
    }, SET_THROTTLE_MS);
    setTimers.set(id, entry);
    return fn();
}

function connectionOf(address) {
    const iface = metadata.findIface(address);
    if (!iface) {
        throw new Error(`unknown device ${address}`);
    }
    const conn = connections[iface];
    if (!conn) {
        throw new Error(`interface ${iface} of ${address} is not enabled`);
    }
    return {iface, conn};
}

/** HM thermostats: CONTROL_MODE is read-only, the modes are set through actions (H-26) */
const HM_MODES = {
    'AUTO-MODE': () => ['AUTO_MODE', true],
    'MANU-MODE': (setpoint) => ['MANU_MODE', setpoint],
    'BOOST-MODE': () => ['BOOST_MODE', true],
    'COMFORT-MODE': () => ['COMFORT_MODE', true],
    'LOWERING-MODE': () => ['LOWERING_MODE', true],
};

/** Words Home Assistant's single-topic conventions send to LEVEL (H-23). */
const LEVEL_WORDS = {OPEN: 1, CLOSE: 0, ON: 1.005, OFF: 0};

async function setValue(address, datapoint, value) {
    const {iface, conn} = connectionOf(address);
    let description = metadata.valueDescription(iface, address, datapoint);
    if (datapoint === 'LEVEL' && typeof value === 'string') {
        const word = value.trim().toUpperCase();
        if (word === 'STOP') {
            if (!metadata.valueDescription(iface, address, 'STOP')) {
                throw new Error(`${address} has no STOP`);
            }
            return setValue(address, 'STOP', true);
        }
        if (word in LEVEL_WORDS) {
            value = LEVEL_WORDS[word];
        }
    }
    if (
        datapoint === 'CONTROL_MODE' &&
        typeof value === 'string' &&
        HM_MODES[value.toUpperCase()] &&
        !isWriteable(description)
    ) {
        const current = values.get(iface, address, 'SET_TEMPERATURE');
        const [dp, v] = HM_MODES[value.toUpperCase()](
            current && typeof current.value === 'number' ? current.value : 20,
        );
        datapoint = dp;
        value = v;
        description = metadata.valueDescription(iface, address, datapoint);
    }
    if (!isWriteable(description)) {
        throw new Error(`${address} ${datapoint} is not writeable`);
    }
    if (!description) {
        log.debug('no paramset description for', iface, address, datapoint);
    }
    const cast = castValue(value, description);
    const call = () => conn.methodCall('setValue', [address, datapoint, cast]);
    return throttled(
        `${iface}.${address}.${datapoint}`,
        iface === ALARM_INTERFACE ? () => alarmWrite(address, datapoint, cast, call) : call,
    );
}

/**
 * An alarm area's values, read once its device is announced: the interface sends events only for
 * changes, and on the system itself there is no store to read them from, so without this a
 * controller would not know an area's state until it changes. Through the system's API the values
 * come at connect anyway.
 */
async function readAlarmValues(devices) {
    const conn = connections[ALARM_INTERFACE];
    for (const device of devices) {
        if (!conn || !device || device.TYPE !== AREA_CHANNEL_TYPE) {
            continue;
        }
        try {
            const paramset = await conn.methodCall('getParamset', [device.ADDRESS, 'VALUES']);
            for (const [datapoint, value] of Object.entries(paramset || {})) {
                if (ignored(ALARM_INTERFACE, device.ADDRESS, datapoint)) {
                    continue;
                }
                publishMessage(values.stored({iface: ALARM_INTERFACE, channel: device.ADDRESS, datapoint, value}));
            }
        } catch (err) {
            log.warn('alarm area', device.ADDRESS + ': reading its values failed:', err.message);
        }
    }
}

/**
 * A write to an alarm area: a refusal of the addon (the area's switch is off, it is not ready, it
 * is armed at the other level) is a warning that says why and what to do, and the area's state
 * is published again, so a controller that showed the command's state goes back to the real one.
 */
async function alarmWrite(address, datapoint, value, call) {
    try {
        return await call();
    } catch (err) {
        const refused = alarmRefusal(err);
        if (!refused) {
            throw err;
        }
        const device = address.split(':')[0];
        log.warn(refusalMessage(datapoint, value, channelName(address) || channelName(device) || device, refused));
        const current = values.get(ALARM_INTERFACE, address, 'STATE');
        if (current) {
            publishMessage(current, {retain: true});
        }
    }
}

/**
 * A write on one of the configured set topics. The topic arrives whole, because a rendered level
 * may contain slashes and the subscription is therefore `<literal>/#`: the topic is looked up as it
 * is, and only when that misses does the positional form after `<name>/set/` get a chance
 * (`hm/set/ABC1234567:1/STATE`, `hm/set/rega/sync`).
 * @param {string} topic
 * @param {*} value
 */
async function handleSetTopic(topic, value) {
    if (value === undefined) {
        log.warn('mqtt ignoring empty payload on', topic);
        return;
    }
    let target = topicIndex.get(topic);
    if (!target) {
        // the reserved namespace stays positional whatever the template says: the address form,
        // the rega commands and the sysvar/program names below <name>/set/ keep working
        const head = `${config.name}/set/`;
        const remainder = topic.startsWith(head)
            ? topic.slice(head.length)
            : templateRemainder(config.topicSet, topic, topicFields);
        const positional = remainder === null ? null : remainder.split('/').filter(Boolean);
        target = positional && positional.length > 0 ? resolveSet(positional, lookup) : null;
    }
    if (!target) {
        // a set subscription that overlaps the status tree (a template whose literal part ends
        // above it) delivers our own publications here - those are not errors
        if (statusLiteral && topic.startsWith(statusLiteral)) {
            return;
        }
        throw new Error('unknown channel, variable or program');
    }
    switch (target.kind) {
        case 'datapoint':
            return setValue(target.address, target.datapoint, value);
        case 'sysvar':
            return regaSync.setVariable(target.name, value);
        case 'program':
            return typeof value === 'boolean'
                ? regaSync.programActive(target.name, value)
                : regaSync.programExecute(target.name);
        case 'command':
            if (target.command === 'sync' && regaSync) {
                return regaSync.syncNames();
            }
            throw new Error('unknown command ' + target.command);
        default:
            throw new Error('unhandled target ' + target.kind);
    }
}

async function handleParamset(parts, value) {
    const whole = value && typeof value === 'object' && !Array.isArray(value);
    const target = resolveParamset(parts, lookup, {single: !whole});
    if (!target) {
        throw new Error(
            whole
                ? 'unknown channel/device or paramset'
                : 'unknown channel/device, paramset or parameter (object payloads set a whole paramset)',
        );
    }
    const {iface, conn} = connectionOf(target.address);
    const description =
        (await metadata.fetchDescription(iface, target.address, target.paramset, (m, p) => conn.methodCall(m, p))) ||
        {};
    const paramset = {};
    const entries = whole ? Object.entries(value) : [[target.param, value]];
    for (const [param, v] of entries) {
        const d = description[param];
        if (!isWriteable(d)) {
            throw new Error(`${target.address} ${target.paramset} ${param} is not writeable`);
        }
        if (!d) {
            log.debug('no paramset description for', iface, target.address, target.paramset, param);
        }
        paramset[param] = castValue(v, d);
    }
    await conn.methodCall('putParamset', [target.address, target.paramset, paramset]);
}

async function handleRpc(parts, value) {
    const [ifaceName, method, callId] = parts;
    const iface = enabled.find((n) => n.toLowerCase() === String(ifaceName).toLowerCase());
    const conn = iface && connections[iface];
    const respond = (payload) => adapter.publish(adapter.topic('response', callId), payload, {retain: false});
    if (!conn) {
        respond({error: `unknown interface ${ifaceName}`});
        throw new Error(`unknown interface ${ifaceName}`);
    }
    const params = Array.isArray(value) ? value : value === undefined ? [] : [value];
    try {
        respond(await conn.methodCall(method, params));
    } catch (err) {
        respond({error: err.message});
        throw err;
    }
}

/*
 * interfaces
 */

function fetchDescriptions(iface, addresses) {
    const conn = connections[iface];
    fetchChain = fetchChain
        .then(() => metadata.fetchDescriptions(iface, (method, params) => conn.methodCall(method, params), {addresses}))
        .catch((err) => log.warn(iface, 'fetching paramset descriptions failed:', err.message))
        .then(scheduleIndex);
    return fetchChain;
}

/**
 * Right after init() the CCU pushes events before it announces its devices (newDevices). On a
 * first start (empty state) those events would lack device/channel/datapoint fields, so they
 * are held per interface until the devices are known (or 10 s passed).
 */
const heldEvents = {};

function holdEvent(iface, event) {
    if (!heldEvents[iface]) {
        return false;
    }
    heldEvents[iface].push(event);
    return true;
}

function releaseEvents(iface) {
    const held = heldEvents[iface];
    if (!held) {
        return;
    }
    delete heldEvents[iface];
    if (held.length > 0) {
        log.debug(iface, 'releasing', held.length, 'events held until the devices were known');
    }
    for (const event of held) {
        onEvent(iface, event);
    }
}

function onEvent(iface, event) {
    if (holdEvent(iface, event)) {
        return;
    }
    if (config.regaPollTrigger && regaSync && `${event.channel}.${event.datapoint}` === config.regaPollTrigger) {
        regaSync.poll().catch((err) => log.warn('rega poll failed:', err.message));
    }
    values.event({iface, ...event}, (message) => {
        if (ignored(iface, event.channel, event.datapoint)) {
            return;
        }
        const description = metadata.valueDescription(iface, event.channel, event.datapoint);
        if (!metadata.device(iface, event.channel)) {
            log.debug(iface, 'event of unknown channel', event.channel);
        } else if (!description) {
            log.debug(iface, 'no description for', event.channel, event.datapoint);
        }
        publishMessage(message, {retain: !isEvent(event.datapoint, description)});
        if (event.datapoint.startsWith('PRESS_') && event.value) {
            // one event item per key channel carrying every press type (HA event entities, H-23)
            publishMessage(
                {
                    ...message,
                    datapoint: 'PRESS',
                    datapointName: message.datapointName.replace(/PRESS_\w+$/, 'PRESS'),
                    value: event.datapoint,
                    payload: event.datapoint,
                },
                {retain: false},
            );
        }
        const notWorking = values.notWorking(message);
        if (notWorking) {
            publishMessage(notWorking);
        }
    });
}

function createConnection(iface) {
    const conn = remote ? hub.connection(iface) : createRpcConnection(iface);
    wireConnection(iface, conn);
    return conn;
}

function createRpcConnection(iface) {
    const ic = interfaceConfig(iface, {tls: config.ccuTls, bidcosBinrpc: config.bidcosBinrpc, local: localMode});
    return new RpcConnection({
        name: iface,
        host: ccuIp,
        protocol: ic.protocol,
        port: ic.port,
        path: ic.path,
        tls: config.ccuTls && !localMode,
        insecure: config.ccuInsecure,
        username: config.ccuUsername,
        password: config.ccuPassword,
        init: ic.init,
        ping: ic.ping,
        pingTimeout: ic.pingTimeout || config.pingTimeout,
        servers,
        initId: `hm2mqtt_${config.name}_${iface}`,
        listDevices: () => metadata.listDevicesAnswer(iface),
        log,
    });
}

/** The connection's events, the same for the CCU's callbacks and openccu-lite's stream. */
function wireConnection(iface, conn) {
    conn.on('connected', (connected) => {
        publishItem(`interface/${iface}/connected`, connected);
        updateConnected();
        if (connected) {
            if (metadata.count(iface) === 0 && !heldEvents[iface]) {
                heldEvents[iface] = [];
                setTimeout(() => releaseEvents(iface), DEVICES_WAIT_MS).unref();
            }
            fetchDescriptions(iface);
            if (iface === ALARM_INTERFACE && !remote) {
                // the areas known from the last run: the interface announces only new ones
                fetchChain = fetchChain.then(() => readAlarmValues(Object.values(metadata.devices[iface] || {})));
            }
        }
    });
    conn.on('event', (event) => onEvent(iface, event));
    conn.on('newDevices', (devices) => {
        const added = metadata.addDevices(iface, devices);
        log.info(
            iface,
            'newDevices:',
            devices.length,
            'announced,',
            added.length,
            'new (',
            metadata.count(iface),
            'known )',
        );
        if (added.length > 0) {
            fetchDescriptions(iface, added).then(() => releaseEvents(iface));
            adapter.publishInfo();
        } else {
            releaseEvents(iface);
        }
        if (iface === ALARM_INTERFACE && !remote && added.length > 0) {
            // after the descriptions, so the values are cast and named as the events' are
            fetchChain = fetchChain.then(() => readAlarmValues(devices.filter((d) => added.includes(d.ADDRESS))));
        }
    });
    conn.on('deleteDevices', (addresses) => {
        const deleted = metadata.deleteDevices(iface, addresses);
        log.info(iface, 'deleteDevices:', deleted.length, 'removed');
        adapter.publishInfo();
        scheduleIndex();
    });
}

/**
 * A value openccu-lite had at connect - its state store, or occulite-client's read of a channel for
 * what the store does not keep - published retained before the first event, `uncertain` when the
 * system restored it after a restart and no device has reported it since.
 * @param {string} ref `<interface>.<channel>.<DATAPOINT>`
 * @param {{value: *, ts?: number, lc?: number, confirmed?: boolean}} v
 */
function publishStored(ref, v) {
    const first = ref.indexOf('.');
    const last = ref.lastIndexOf('.');
    const iface = ref.slice(0, first);
    const channel = ref.slice(first + 1, last);
    const datapoint = ref.slice(last + 1);
    if (!enabled.includes(iface) || datapoint.startsWith('PRESS_') || ignored(iface, channel, datapoint)) {
        return;
    }
    const message = values.stored({iface, channel, datapoint, ...v});
    const description = metadata.valueDescription(iface, channel, datapoint);
    publishMessage(message, {retain: !isEvent(datapoint, description)});
}

/**
 * The addons' interfaces to follow on openccu-lite (the alarm addon's areas, --alarm): where the
 * system runs them, whatever --interfaces says - an addon's interface is not a CCU's.
 */
function addonInterfaces() {
    return config.alarm && (remote || choice.kind === 'on-system') ? ADDON_INTERFACE_NAMES : [];
}

/** The interfaces of a remote openccu-lite: the configured ones it runs (or all it runs, with auto). */
function liteInterfaces(listed) {
    const offered = hub.interfaceNames();
    const wanted = [...(listed || INTERFACE_NAMES), ...addonInterfaces()];
    const missing = (listed || []).filter((iface) => !offered.includes(iface));
    if (missing.length > 0) {
        log.info('openccu-lite does not run', missing.join(', '), '- left out until it does');
    }
    return ALL_INTERFACE_NAMES.filter((iface) => wanted.includes(iface) && offered.includes(iface));
}

/** Every value the system has, published retained. */
function publishAllStored(entries) {
    let count = 0;
    for (const [ref, v] of entries) {
        publishStored(ref, v);
        count += 1;
    }
    log.info('occulite:', count, 'values from the system');
}

/** A remote openccu-lite's connection: values after a reconnect or a resync, interfaces that appear. */
function wireHub(listed) {
    hub.on('values', publishAllStored);
    hub.on('stored', (ev) => publishStored(ev.ref, ev));
    hub.on('interface', ({interface: iface, state}) => {
        if (
            ['added', 'up', 'restarted'].includes(state) &&
            [...(listed || INTERFACE_NAMES), ...addonInterfaces()].includes(iface)
        ) {
            addInterface(iface);
        }
    });
}

/*
 * rega
 */

async function startRega() {
    if (regaSync instanceof LiteNames) {
        // one line, once: everything a ReGa box could do and this one cannot (porting invariant 4).
        // The options stay accepted so a configuration works on both kinds of box.
        log.info(
            'occulite: no ReGaHSS on openccu-lite - system variables, programs and the ReGa value cache are',
            'not available; --rega-poll-interval, --rega-poll-trigger, --publish-cache and the',
            'sysvar/program topics do nothing here',
        );
    }
    try {
        await regaSync.syncNames();
    } catch (err) {
        log.warn(
            regaSync.label + ': names not available (' + err.message + '), using',
            Object.keys(regaSync.channelNames).length,
            'cached names',
        );
    }
    warnDuplicateNames();
    attachProvider();
    regaSync.startPolling(config.regaPollInterval);
    if (regaSync.rega) {
        loadCache().catch((err) => log.warn('rega getValues failed:', err.message));
    }
    if (config.regaNamesInterval > 0) {
        timers.push(setInterval(() => resyncNames(), config.regaNamesInterval * 1000));
    }
}

/** The provider's events, wired the same way whichever provider it is. */
function attachProvider() {
    regaSync.on('names', scheduleIndex);
    regaSync.on('sysvar', publishRega);
    regaSync.on('program', publishRega);
    regaSync.on('polled', () => {
        if (!regaOk) {
            regaOk = true;
            log.info(regaSync.label + ' connected');
            updateConnected();
        }
    });
    regaSync.on('error', () => {
        if (regaOk) {
            regaOk = false;
            log.warn(regaSync.label + ' disconnected');
            updateConnected();
        }
    });
}

function warnDuplicateNames() {
    // channels only: a device named like its channel (an alarm area, a one-channel device) shares
    // no topic with it
    const duplicates = Object.entries(
        Object.entries(regaSync.channelNames)
            .filter(([address]) => address.includes(':'))
            .reduce((acc, [, name]) => ((acc[name] = (acc[name] || 0) + 1), acc), {}),
    )
        .filter(([, n]) => n > 1)
        .map(([name]) => name);
    if (duplicates.length > 0) {
        log.warn(
            'duplicate channel names share a topic:',
            duplicates.slice(0, 20).join(', '),
            duplicates.length > 20 ? '…' : '',
        );
    }
}

function resyncNames() {
    return regaSync.syncNames().catch((err) => log.warn(regaSync.label + ' names re-sync failed:', err.message));
}

/** The ReGa's copy of every datapoint value: seeds the value store, published with --publish-cache. */
async function loadCache() {
    const list = await regaSync.rega.getValues();
    let published = 0;
    for (const dp of list) {
        const iface = String(dp.name).split('.')[0];
        if (!enabled.includes(iface)) {
            continue;
        }
        const message = values.cached(dp);
        if (!message) {
            continue;
        }
        if (config.publishCache && !message.datapoint.startsWith('PRESS_')) {
            const description = metadata.valueDescription(iface, message.channel, message.datapoint);
            publishMessage(message, {retain: !isEvent(message.datapoint, description)});
            published += 1;
        }
    }
    log.info('rega getValues:', list.length, 'values cached', config.publishCache ? `, ${published} published` : '');
}

/*
 * lifecycle
 */

async function start() {
    adapter.start();
    if (remote) {
        await startRemote();
        return;
    }
    if (choice.redetect) {
        // nothing answered the probe at start (the address was down or still booting): an
        // openccu-lite that comes up later is connected through its API, which needs a fresh start -
        // the service manager (systemd, docker's restart policy, the addon's monit) starts it again
        redetect = watchForLite({
            url: metaUrl,
            intervalMs: REDETECT_MS,
            log,
            onLite: () => {
                log.warn('openccu-lite answers on', host, 'now - restarting to connect through its API');
                adapter.shutdown('openccu-lite detected', 1);
            },
        });
    }
    ccuIp = await resolveCcu();
    if (regaSync && regaSync.rega) {
        regaSync.rega.host = ccuIp;
        regaSync.rega.url = regaSync.rega.url.replace(host, ccuIp);
        regaSync.rega.webUrl = regaSync.rega.webUrl.replace(host, ccuIp);
    } else if (regaSync) {
        regaSync.setHost(ccuIp);
    }
    const listed = parseInterfaces(config.interfaces);
    enabled = listed || (await probeInterfaces(ccuIp, {tls: config.ccuTls, local: localMode}));
    // the addons' interfaces on the system's loopback (the alarm addon may not be installed)
    const addons = localMode ? addonInterfaces() : [];
    enabled = [...enabled, ...(await probeInterfaces(ccuIp, {local: true, names: addons}))];
    if (enabled.length === 0) {
        // nothing answers yet: on the box itself the interface processes are still starting, which is
        // no fault; the probe goes on (B-1)
        (localMode ? log.info : log.warn)(
            'no interface answers on',
            host,
            'yet - probing again' + (localMode ? '' : '; check --ccu-address / --interfaces if this stays'),
        );
    }
    log.info('interfaces:', enabled.join(', ') || '(none)');
    // locally the CCU calls back over loopback, so nothing of ours needs to listen on the LAN
    const listenAddress = config.listenAddress || (localMode ? '127.0.0.1' : firstIp());
    servers = new RpcServers({
        listenAddress,
        initAddress: config.initAddress,
        xmlrpcPort: config.xmlrpcPort,
        binrpcPort: config.binrpcPort,
        log,
        ownPrefix: `hm2mqtt_${config.name}_`,
    });
    for (const iface of enabled) {
        connections[iface] = createConnection(iface);
        publishItem(`interface/${iface}/connected`, false);
    }
    publishCounters();
    if (regaSync) {
        await startRega();
    }
    rebuildIndex();
    await Promise.all(enabled.map((iface) => connections[iface].start()));
    updateConnected();
    adapter.publishInfo();
    const watched = [...(listed ? [] : INTERFACE_NAMES), ...addons].filter((iface) => !enabled.includes(iface));
    if (watched.length > 0) {
        interfaceWatch = watchInterfaces(ccuIp, watched, {tls: config.ccuTls, local: localMode, onFound: addInterface});
    }

    timers.push(setInterval(publishCounters, COUNTER_INTERVAL_MS));
    if (config.dutyCycleInterval > 0) {
        timers.push(setInterval(() => pollDutyCycle(), config.dutyCycleInterval * 1000));
        setTimeout(() => pollDutyCycle(), 5000);
    }
    timers.push(setInterval(() => values.save(), VALUES_SAVE_MS));
}

/** A remote openccu-lite: one connection through its API, no callback servers, no port probing. */
async function startRemote() {
    const listed = parseInterfaces(config.interfaces);
    const box = await hub.start();
    enabled = liteInterfaces(listed);
    wireHub(listed);
    log.info('interfaces:', enabled.join(', ') || '(none)');
    for (const iface of enabled) {
        connections[iface] = createConnection(iface);
        publishItem(`interface/${iface}/connected`, false);
    }
    publishCounters();
    if (regaSync) {
        await startRega();
    }
    rebuildIndex();
    await Promise.all(enabled.map((iface) => connections[iface].start()));
    // the values the system had at connect came before the interfaces were chosen
    publishAllStored(box.values.entries());
    updateConnected();
    adapter.publishInfo();
    timers.push(setInterval(publishCounters, COUNTER_INTERVAL_MS));
    if (config.dutyCycleInterval > 0) {
        timers.push(setInterval(() => pollDutyCycle(), config.dutyCycleInterval * 1000));
        setTimeout(() => pollDutyCycle(), 5000);
    }
    timers.push(setInterval(() => values.save(), VALUES_SAVE_MS));
}

/** An interface the start probe missed answers now: subscribe to it like to the others (B-1). */
function addInterface(iface) {
    if (enabled.includes(iface)) {
        return;
    }
    enabled = ALL_INTERFACE_NAMES.filter((name) => name === iface || enabled.includes(name));
    log.info('interface', iface, 'answers now - interfaces:', enabled.join(', '));
    connections[iface] = createConnection(iface);
    publishItem(`interface/${iface}/connected`, false);
    rebuildIndex();
    updateConnected();
    adapter.publishInfo();
    connections[iface].start().catch((err) => log.warn('rpc', iface, 'start failed:', err.message));
}

async function shutdown() {
    for (const watch of [interfaceWatch, redetect]) {
        if (watch) {
            watch.stop();
        }
    }
    for (const timer of timers) {
        clearInterval(timer);
    }
    for (const entry of setTimers.values()) {
        clearTimeout(entry.timer);
    }
    values.stop();
    if (regaSync) {
        regaSync.stopPolling();
    }
    for (const connection of [hub, namesHub]) {
        if (connection) {
            connection.stop();
        }
    }
    // state first: the core gives onShutdown two seconds, the de-init may not answer
    values.save();
    metadata.save();
    const stopAll = Promise.all(Object.values(connections).map((conn) => conn.stop()));
    await Promise.race([stopAll, new Promise((resolve) => setTimeout(resolve, STOP_TIMEOUT_MS))]);
    if (servers) {
        await Promise.race([servers.close(), new Promise((resolve) => setTimeout(resolve, 300))]);
    }
}

start().catch((err) => {
    log.error('start failed:', err.message);
    adapter.shutdown('start failed', 1);
});
