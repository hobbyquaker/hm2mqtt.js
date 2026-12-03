// The addon's two shell scripts - update_script (the installer) and rc.d/hm2mqtt - run in a sandbox:
// copies whose absolute paths point below a temporary root, with stubs for the commands that would
// touch the host (mount, logger, sync, start-stop-daemon) and for bin/update_addon, which is Tcl.
// What is checked is the difference between a CCU / OpenCCU and openccu-lite: the exit code of a
// fresh install, and what `uninstall` removes.

import {test, describe, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const FILES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'addon', 'files');
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

let base;
before(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'hm2mqtt-addon-scripts-'));
});
after(() => {
    fs.rmSync(base, {recursive: true, force: true});
});

// every absolute path the scripts name, moved below the sandbox root
function rewrite(source, root) {
    // /tmp/ first: the sandbox root itself may lie below /tmp
    return source
        .replaceAll('/tmp/', `${root}/tmp/`)
        .replaceAll('/usr/local', `${root}/usr/local`)
        .replaceAll(' /VERSION ', ` ${root}/VERSION `)
        .replaceAll('/usr/bin/occulited', `${root}/usr/bin/occulited`)
        .replaceAll('/usr/bin/monit', `${root}/usr/bin/monit`)
        .replaceAll('/run/addon-', `${root}/run/addon-`)
        .replaceAll('/var/run/', `${root}/var/run/`);
}

function executable(file, content) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, content);
    fs.chmodSync(file, 0o755);
}

// A sandbox: the firmware's markers as given, and the package as the installer unpacks it.
function sandbox(name, {version, occulited = false} = {}) {
    const root = path.join(base, name);
    for (const dir of ['usr/local', 'usr/bin', 'tmp', 'var/run', 'run', 'stubs', 'pkg']) {
        fs.mkdirSync(path.join(root, dir), {recursive: true});
    }
    if (version !== undefined) {
        fs.writeFileSync(path.join(root, 'VERSION'), version);
    }
    if (occulited) {
        executable(path.join(root, 'usr/bin/occulited'), '#!/bin/sh\n');
    }
    for (const stub of ['mount', 'logger', 'sync', 'start-stop-daemon']) {
        executable(path.join(root, 'stubs', stub), '#!/bin/sh\nexit 0\n');
    }

    const pkg = path.join(root, 'pkg');
    fs.cpSync(path.join(FILES, 'hm2mqtt'), path.join(pkg, 'hm2mqtt'), {recursive: true});
    fs.copyFileSync(path.join(FILES, 'hm2mqtt.cfg'), path.join(pkg, 'hm2mqtt.cfg'));
    executable(
        path.join(pkg, 'update_script'),
        rewrite(fs.readFileSync(path.join(FILES, 'update_script'), 'utf8'), root),
    );
    const rc = path.join(pkg, 'hm2mqtt/rc.d/hm2mqtt');
    executable(rc, rewrite(fs.readFileSync(rc, 'utf8'), root));
    // records its arguments instead of editing hm_addons.cfg
    executable(path.join(pkg, 'hm2mqtt/bin/update_addon'), `#!/bin/sh\necho "$*" >> ${root}/update_addon.log\n`);
    // a hidden file, as the daemon's state directory may hold one
    fs.writeFileSync(path.join(pkg, 'hm2mqtt/.hidden'), '');

    const env = {...process.env, PATH: `${path.join(root, 'stubs')}:${process.env.PATH}`};
    const run = (script, args, cwd) => spawnSync('sh', [script, ...args], {cwd, env, encoding: 'utf8'});
    return {
        root,
        conf: path.join(root, 'usr/local/etc/config'),
        addonDir: path.join(root, 'usr/local/addons/hm2mqtt'),
        install: () => run(path.join(pkg, 'update_script'), [], pkg),
        rc: (...args) => run(path.join(root, 'usr/local/etc/config/rc.d/hm2mqtt'), args, root),
        calls() {
            const log = path.join(root, 'update_addon.log');
            return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
        },
    };
}

const exists = (file) => fs.lstatSync(file, {throwIfNoEntry: false}) !== undefined;

describe('addon update_script', () => {
    test('a CCU: a fresh install asks for the reboot (exit 10), an update does not', () => {
        const box = sandbox('ccu-install', {version: 'VERSION=3.89.8.20260101\nPRODUCT=OpenCCU\nPLATFORM=ova\n'});
        const first = box.install();
        assert.equal(first.status, 10, first.stderr);
        assert.deepEqual(box.calls(), ['hm2mqtt hm2mqtt.cfg']);
        assert.ok(fs.lstatSync(path.join(box.conf, 'rc.d/hm2mqtt')).isSymbolicLink());
        assert.ok(fs.lstatSync(path.join(box.conf, 'addons/www/hm2mqtt')).isSymbolicLink());
        assert.ok(exists(path.join(box.addonDir, 'etc/hm2mqtt.env')));

        const second = box.install();
        assert.equal(second.status, 0, second.stderr);
    });

    test('a firmware without /VERSION (the CCU3 install chroot) is a CCU', () => {
        const box = sandbox('chroot-install');
        assert.equal(box.install().status, 10);
    });

    test('VARIANT=lite alone is not openccu-lite', () => {
        const box = sandbox('variant-install', {version: 'VERSION=3.89.8\nVARIANT=lite\n'});
        assert.equal(box.install().status, 10);
    });

    test('openccu-lite (LITE= in /VERSION): no reboot request, fresh install and update exit 0', () => {
        const box = sandbox('lite-install', {
            version: 'VERSION=3.89.8\nPRODUCT=OpenCCU\nVARIANT=lite\nLITE=2.1.0-rc.1\n',
        });
        const first = box.install();
        assert.equal(first.status, 0, first.stderr);
        // the installer runs as root there too and registers the addon as on a CCU
        assert.deepEqual(box.calls(), ['hm2mqtt hm2mqtt.cfg']);
        assert.ok(fs.lstatSync(path.join(box.conf, 'rc.d/hm2mqtt')).isSymbolicLink());
        assert.ok(exists(path.join(box.addonDir, 'etc/hm2mqtt.env')));
        assert.equal(box.install().status, 0);
    });

    test('openccu-lite (occulited, no LITE= line): exit 0', () => {
        const box = sandbox('occulited-install', {version: 'VERSION=3.89.8\n', occulited: true});
        assert.equal(box.install().status, 0);
    });
});

describe('addon rc.d uninstall', () => {
    test('a CCU: the entry, the links and the addon directory are removed', () => {
        const box = sandbox('ccu-uninstall', {version: 'VERSION=3.89.8\nPRODUCT=OpenCCU\n'});
        assert.equal(box.install().status, 10);
        const result = box.rc('uninstall');
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, '');
        assert.deepEqual(box.calls(), ['hm2mqtt hm2mqtt.cfg', 'hm2mqtt']);
        assert.ok(!exists(path.join(box.conf, 'rc.d/hm2mqtt')));
        assert.ok(!exists(path.join(box.conf, 'addons/www/hm2mqtt')));
        assert.ok(!exists(box.addonDir));
    });

    test('openccu-lite: only the addon directory is emptied, without an error line', (t) => {
        const box = sandbox('lite-uninstall', {version: 'VERSION=3.89.8\nVARIANT=lite\nLITE=2.1.0-rc.1\n'});
        assert.equal(box.install().status, 0);
        // what the addon's user finds there: root's directories, and an hm_addons.cfg it cannot read
        const locked = [path.join(box.conf, 'rc.d'), path.join(box.conf, 'addons/www'), path.dirname(box.addonDir)];
        fs.chmodSync(path.join(box.conf, 'hm_addons.cfg'), 0o000);
        for (const dir of locked) {
            fs.chmodSync(dir, 0o555);
        }
        t.after(() => {
            for (const dir of locked) {
                fs.chmodSync(dir, 0o755);
            }
        });

        const result = box.rc('uninstall');
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, '');
        assert.doesNotMatch(result.stdout, /denied/i);
        // no hm_addons.cfg call
        assert.deepEqual(box.calls(), ['hm2mqtt hm2mqtt.cfg']);
        // the system removes these itself
        assert.ok(exists(path.join(box.conf, 'rc.d/hm2mqtt')));
        assert.ok(exists(path.join(box.conf, 'addons/www/hm2mqtt')));
        // the directory stays, empty - the configuration and hidden files included
        assert.deepEqual(fs.readdirSync(box.addonDir), []);
    });

    test(
        'a CCU run as the addon user would fail loudly - the lite branch is what keeps it quiet',
        {skip: isRoot},
        (t) => {
            const box = sandbox('ccu-locked-uninstall', {version: 'VERSION=3.89.8\n'});
            assert.equal(box.install().status, 10);
            const locked = [path.join(box.conf, 'rc.d'), path.join(box.conf, 'addons/www'), path.dirname(box.addonDir)];
            for (const dir of locked) {
                fs.chmodSync(dir, 0o555);
            }
            t.after(() => {
                for (const dir of locked) {
                    fs.chmodSync(dir, 0o755);
                }
            });
            const result = box.rc('uninstall');
            assert.match(result.stderr, /denied/i);
        },
    );
});
