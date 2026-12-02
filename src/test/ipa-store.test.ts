import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { IpaStore } from '../main/ipaStore';

const requiresShebang = { skip: process.platform === 'win32' && 'Fixture uses a POSIX shebang.' };
const options = ['--non-interactive', '--format', 'json'];

async function fixture(t: TestContext) {
  const temporaryDir = await mkdtemp(path.join(os.tmpdir(), 'pigport-ipa-store-'));
  t.after(() => rm(temporaryDir, { recursive: true, force: true }));
  const dir = await realpath(temporaryDir);
  const executable = path.join(dir, 'fake-ipatool.cjs');
  const log = path.join(dir, 'calls.jsonl');
  await writeFile(executable, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const invocation = process.argv.slice(2);
assert.deepEqual(invocation.slice(0, 3), ['--non-interactive', '--format', 'json']);
const [command, ...args] = invocation.slice(3);
fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify(invocation) + '\\n');
const reply = (data) => console.log(JSON.stringify(data));

switch (command) {
  case 'auth':
    assert.deepEqual(args, ['info']);
    if (fs.existsSync(path.join(__dirname, 'signed-in'))) {
      reply({ success: true, email: 'example@example.invalid', name: 'Fixture account', token: 'fixture-token' });
    } else {
      reply({ error: 'failed to get account: item not found' });
      process.exitCode = 1;
    }
    break;
  case 'search':
    assert.deepEqual(args, ['--platform', 'iphone', '--limit', '15', '--', '--query with spaces']);
    console.log('ignored diagnostic');
    reply({ apps: [
      { id: 42, name: 'Test game', bundleID: 'io.pigport.fixture', version: '1.2', price: 0 },
      { id: 0, name: 'Invalid game', bundleID: 'io.pigport.invalid' }
    ] });
    break;
  case 'download': {
    assert.equal(args.length, 6);
    assert.deepEqual(args.slice(0, 3), ['--platform', 'iphone', '--app-id']);
    assert.equal(args[4], '--output');
    const [id, staged] = [args[3], args[5]];
    assert.equal(path.dirname(path.dirname(staged)), __dirname);
    fs.writeFileSync(staged, 'fixture IPA', { flag: 'wx' });
    if (id === '43') fs.writeFileSync(path.join(__dirname, 'raced.ipa'), 'another download', { flag: 'wx' });
    if (id === '44') {
      reply({ error: 'license is required for fixture account' });
      process.exitCode = 1;
    } else {
      reply({ success: true, output: staged });
    }
    break;
  }
  default:
    throw new Error('Unexpected IPATool command.');
}
`, { mode: 0o700 });
  const calls = async (): Promise<string[][]> =>
    (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  return { dir, store: new IpaStore(executable), calls };
}

test('IPA Store exposes only sanitized account status and valid App Store search rows', requiresShebang, async (t) => {
  const { dir, store, calls } = await fixture(t);
  assert.deepEqual(await store.status(), { signedIn: false });
  await writeFile(path.join(dir, 'signed-in'), '');
  assert.deepEqual(await store.status(), { signedIn: true });
  assert.deepEqual(await store.search('  --query with spaces  '), [
    { id: 42, name: 'Test game', bundleId: 'io.pigport.fixture', version: '1.2' },
  ]);
  assert.deepEqual((await calls()).map((call) => call[options.length]), ['auth', 'auth', 'search']);
});

test('IPA Store download never purchases and publishes only to a free destination', requiresShebang, async (t) => {
  const { dir, store, calls } = await fixture(t);
  const destination = path.join(dir, 'My game.ipa');
  assert.equal(await store.download(42, destination), destination);
  assert.equal(await readFile(destination, 'utf8'), 'fixture IPA');
  assert.equal((await stat(destination)).mode & 0o777, 0o600);
  await assert.rejects(store.download(42, destination), /đã tồn tại/);
  assert.equal(await readFile(destination, 'utf8'), 'fixture IPA');

  const raced = path.join(dir, 'raced.ipa');
  await assert.rejects(store.download(43, raced), /đã tồn tại/);
  assert.equal(await readFile(raced, 'utf8'), 'another download');
  await assert.rejects(store.download(44, path.join(dir, 'unlicensed.ipa')), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /chưa có quyền tải/);
    assert.doesNotMatch(error.message, /fixture account/);
    return true;
  });

  const invocations = await calls();
  assert.deepEqual(invocations.map((call) => call.slice(0, -1)),
    ['42', '43', '44'].map((id) => [...options, 'download', '--platform', 'iphone', '--app-id', id, '--output']));
  assert.deepEqual((await readdir(dir)).sort(), ['My game.ipa', 'calls.jsonl', 'fake-ipatool.cjs', 'raced.ipa'].sort());
});
