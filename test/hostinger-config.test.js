'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Readable } = require('node:stream');
const { validatePayload, decodePayload, configureMigration, escapePgpass, main } = require('../deploy/hostinger/configurar-migracao.cjs');

function payload() {
  return {
    version: 1,
    app: {
      SESSION_SECRET: 'private-session-$KEEP-"quotes"-\\-and-\'apostrophe\'-123456789',
      PRIVACY_CONTROLLER: 'Igreja de teste $LITERAL "aspas" e apóstrofo\' com \\',
      PRIVACY_EMAIL: 'privacidade@example.invalid',
      RESEND_API_KEY: 'private-mail-$KEY="literal"',
      EMAIL_FROM: 'Igreja $LITERAL <envio@example.invalid>',
      LOGIN_MAX_ATTEMPTS: '5',
      LOGIN_BLOCK_MINUTES: '15'
    },
    source: {
      host: 'database.proxy.rlwy.net', port: 12345, user: 'source:user\\name',
      password: 'private-source-$KEY:\\"\'password', database: 'railway:database\\name', sslmode: 'require'
    }
  };
}

function directory(t) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'igreja-hostinger-test-'));
  t.after(() => {
    const absolute = path.resolve(temporary);
    assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
    assert.match(path.basename(absolute), /^igreja-hostinger-test-/);
    assert.equal(fs.lstatSync(absolute).isSymbolicLink(), false);
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  return temporary;
}

function rawEnvironment(file) {
  return Object.fromEntries(fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => {
    const separator = line.indexOf('=');
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
}

function passFields(line) {
  const fields = [''];
  const value = line.replace(/\n$/, '');
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '\\') fields[fields.length - 1] += value[++i];
    else if (value[i] === ':') fields.push('');
    else fields[fields.length - 1] += value[i];
  }
  return fields;
}

function capture() {
  let text = '';
  return { stream: { write: chunk => { text += chunk; } }, value: () => text };
}

test('creates matching private database credentials and preserves raw app values without interpolation', t => {
  const output = directory(t);
  const original = payload();
  const result = configureMigration(original, output);
  assert.deepEqual(result.created, ['.env', '.env.app', '.env.db', '.migration-private/source.env', '.migration-private/source.pgpass']);
  const app = rawEnvironment(path.join(output, '.env.app'));
  for (const [key, value] of Object.entries(original.app)) assert.equal(app[key], value, key);
  const db = rawEnvironment(path.join(output, '.env.db'));
  assert.deepEqual(Object.keys(db), ['POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD']);
  assert.equal(db.POSTGRES_DB, 'igreja');
  assert.equal(db.POSTGRES_USER, 'igreja');
  assert.match(db.POSTGRES_PASSWORD, /^[a-f0-9]{64}$/);
  assert.equal(app.DB_PASSWORD, db.POSTGRES_PASSWORD);
  assert.notEqual(db.POSTGRES_PASSWORD, original.source.password);
  assert.notEqual(db.POSTGRES_PASSWORD, original.app.SESSION_SECRET);
  assert.equal(fs.readFileSync(path.join(output, '.env'), 'utf8'), 'APP_IMAGE_TAG=local\n');
  const sourceText = fs.readFileSync(path.join(output, '.migration-private/source.env'), 'utf8');
  assert.equal(sourceText.includes(original.source.password), false);
  const source = rawEnvironment(path.join(output, '.migration-private/source.env'));
  assert.equal(source.PGHOST, original.source.host);
  assert.equal(source.PGPORT, String(original.source.port));
  assert.equal(source.PGPASSFILE, '/run/secrets/source.pgpass');
  assert.equal(source.PGSSLMODE, 'require');
  assert.deepEqual(passFields(fs.readFileSync(path.join(output, '.migration-private/source.pgpass'), 'utf8')),
    [original.source.host, String(original.source.port), original.source.database, original.source.user, original.source.password]);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(output, '.migration-private')).mode & 0o777, 0o700);
    for (const file of result.created) assert.equal(fs.statSync(path.join(output, file)).mode & 0o777, 0o600, file);
  }
  assert.deepEqual(payload(), original, 'caller payload is not mutated');
});

test('accepts empty optional e-mail configuration and requires encrypted source connections by default', () => {
  const input = payload();
  input.app.RESEND_API_KEY = '';
  input.app.EMAIL_FROM = '';
  input.app.LOGIN_MAX_ATTEMPTS = 6;
  delete input.source.sslmode;
  const validated = validatePayload(input);
  assert.equal(validated.app.RESEND_API_KEY, '');
  assert.equal(validated.app.EMAIL_FROM, '');
  assert.equal(validated.app.LOGIN_MAX_ATTEMPTS, '6');
  assert.equal(validated.source.sslmode, 'require');
  assert.equal(escapePgpass('a:b\\c'), 'a\\:b\\\\c');
});

test('refuses invalid schema, internal or unrelated hosts, injection and invalid connection fields before writing', t => {
  const output = directory(t);
  const invalid = [
    p => { p.version = 2; },
    p => { p.unexpected = 'secret'; },
    p => { delete p.app.SESSION_SECRET; },
    p => { p.app = []; },
    p => { p.app.UNEXPECTED_SECRET = 'secret'; },
    p => { p.app.SESSION_SECRET = 'short'; },
    p => { p.app.SESSION_SECRET = 'troque-' + 's'.repeat(40); },
    p => { p.app.SESSION_SECRET += '\nEVIL=1'; },
    p => { p.app.PRIVACY_CONTROLLER = 'Igreja\rINJECT=1'; },
    p => { p.app.PRIVACY_EMAIL = 'invalid-address'; },
    p => { p.app.EMAIL_FROM = 'invalid-address'; },
    p => { p.app.RESEND_API_KEY += '\0'; },
    p => { p.app.LOGIN_MAX_ATTEMPTS = 0; },
    p => { p.app.LOGIN_BLOCK_MINUTES = '1.2'; },
    p => { p.source.host = 'postgres.railway.internal'; },
    p => { p.source.host = 'proxy.rlwy.net.attacker.invalid'; },
    p => { p.source.host = '127.0.0.1'; },
    p => { p.source.host = 'database.proxy.rlwy.net\nPGPASSWORD=1'; },
    p => { p.source.port = 0; },
    p => { p.source.port = 65536; },
    p => { p.source.password = 'source\nsecret'; },
    p => { p.source.user = null; },
    p => { p.source.database = ''; },
    p => { p.source.sslmode = 'invalid-mode'; },
    p => { p.source.sslmode = 'disable'; },
    p => { p.source.sslmode = 'allow'; },
    p => { p.source.sslmode = 'prefer'; },
    p => { p.source.unexpected = 'secret'; }
  ];
  for (const change of invalid) {
    const input = payload();
    change(input);
    assert.throws(() => configureMigration(input, output));
    assert.deepEqual(fs.readdirSync(output), []);
  }
});

test('decodes only canonical bounded base64 JSON and does not disclose invalid input in errors', () => {
  const encoded = Buffer.from(JSON.stringify(payload())).toString('base64');
  assert.deepEqual(decodePayload('\n' + encoded + '\n'), validatePayload(payload()));
  const invalidUtfPayload = payload();
  invalidUtfPayload.app.PRIVACY_CONTROLLER = 'UTF8MARKER';
  const [before, after] = JSON.stringify(invalidUtfPayload).split('UTF8MARKER');
  const invalidUtf8 = Buffer.concat([Buffer.from(before), Buffer.from([0xc3, 0x28]), Buffer.from(after)]).toString('base64');
  for (const input of [null, '', 'not-base64-private-secret!', 'A'.repeat(65540),
    invalidUtf8,
    Buffer.from('{broken-private-secret').toString('base64'),
    Buffer.from(JSON.stringify({ ...payload(), version: 3 })).toString('base64')]) {
    assert.throws(() => decodePayload(input), error => !error.message.includes('private-secret'));
  }
});

test('does not overwrite prior configuration or create partial files when a target already exists', t => {
  const output = directory(t);
  fs.writeFileSync(path.join(output, '.env'), 'EXISTING=private-original\n');
  assert.throws(() => configureMigration(payload(), output), /Já existe/);
  assert.equal(fs.readFileSync(path.join(output, '.env'), 'utf8'), 'EXISTING=private-original\n');
  assert.deepEqual(fs.readdirSync(output), ['.env']);
});

test('a repeated import preserves every original private file byte for byte', t => {
  const output = directory(t);
  const result = configureMigration(payload(), output);
  const snapshots = result.created.map(file => fs.readFileSync(path.join(output, file)));
  assert.throws(() => configureMigration(payload(), output), /Já existe/);
  result.created.forEach((file, index) => assert.deepEqual(fs.readFileSync(path.join(output, file)), snapshots[index], file));
});

test('refuses output directory links and pre-existing private-directory links without following them', t => {
  const fixture = directory(t);
  const target = path.join(fixture, 'target');
  const output = path.join(fixture, 'output');
  const link = path.join(fixture, 'linked-output');
  fs.mkdirSync(target);
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(target, 'preserve.txt'), 'keep-private-data');
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => configureMigration(payload(), link), /sem links simbólicos/);
  fs.symlinkSync(target, path.join(output, '.migration-private'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => configureMigration(payload(), output), /Já existe/);
  assert.equal(fs.readFileSync(path.join(target, 'preserve.txt'), 'utf8'), 'keep-private-data');
  assert.deepEqual(fs.readdirSync(target), ['preserve.txt']);
});

test('rolls back only its own files after a partial write fails, preserving unrelated files and hiding filesystem errors', t => {
  const output = directory(t);
  fs.writeFileSync(path.join(output, 'unrelated.txt'), 'must-stay');
  const io = Object.create(fs);
  let writes = 0;
  io.writeFileSync = (...args) => {
    if (++writes === 3) throw new Error('private-filesystem-secret');
    return fs.writeFileSync(...args);
  };
  assert.throws(() => configureMigration(payload(), output, { fileSystem: io }), error =>
    /Não foi possível criar/.test(error.message) && !error.message.includes('private-filesystem-secret'));
  assert.deepEqual(fs.readdirSync(output), ['unrelated.txt']);
  assert.equal(fs.readFileSync(path.join(output, 'unrelated.txt'), 'utf8'), 'must-stay');
});

test('an exclusive-create race preserves the other writer file and removes only this import files', t => {
  const output = directory(t);
  const io = Object.create(fs);
  let opens = 0;
  io.openSync = (file, ...args) => {
    if (++opens === 2) fs.writeFileSync(file, 'other-writer-data', { flag: 'wx' });
    return fs.openSync(file, ...args);
  };
  assert.throws(() => configureMigration(payload(), output, { fileSystem: io }));
  assert.deepEqual(fs.readdirSync(output), ['.env.app']);
  assert.equal(fs.readFileSync(path.join(output, '.env.app'), 'utf8'), 'other-writer-data');
});

test('metadata failure after exclusive creation closes the descriptor and removes the empty private file', t => {
  const output = directory(t);
  const io = Object.create(fs);
  const descriptors = new Set();
  io.openSync = (...args) => {
    const descriptor = fs.openSync(...args);
    descriptors.add(descriptor);
    return descriptor;
  };
  io.closeSync = descriptor => {
    fs.closeSync(descriptor);
    descriptors.delete(descriptor);
  };
  io.fstatSync = () => { throw Object.assign(new Error('private-stat-error'), { code: 'EIO' }); };
  assert.throws(() => configureMigration(payload(), output, { fileSystem: io }), error =>
    /Não foi possível criar/.test(error.message) && !error.message.includes('private-stat-error'));
  assert.equal(descriptors.size, 0);
  assert.deepEqual(fs.readdirSync(output), []);
  assert.doesNotThrow(() => configureMigration(payload(), output));
});

test('a replaced path before metadata verification remains intact when its opened identity differs', t => {
  const output = directory(t);
  const io = Object.create(fs);
  let first = true;
  io.openSync = (file, ...args) => {
    const descriptor = fs.openSync(file, ...args);
    if (first) {
      first = false;
      fs.renameSync(file, path.join(output, 'moved-original.env'));
      fs.writeFileSync(file, 'new-owner-data', { flag: 'wx' });
    }
    return descriptor;
  };
  assert.throws(() => configureMigration(payload(), output, { fileSystem: io }), /substituído/);
  assert.equal(fs.readFileSync(path.join(output, '.env'), 'utf8'), 'new-owner-data');
  assert.deepEqual(fs.readdirSync(output).sort(), ['.env', 'moved-original.env']);
});

test('a replaced path is not deleted during rollback', t => {
  const output = directory(t);
  const io = Object.create(fs);
  let writes = 0;
  io.writeFileSync = (...args) => {
    if (++writes === 3) {
      fs.renameSync(path.join(output, '.env'), path.join(output, 'moved-import.env'));
      fs.writeFileSync(path.join(output, '.env'), 'replacement-must-stay', { flag: 'wx' });
      throw new Error('stop');
    }
    return fs.writeFileSync(...args);
  };
  assert.throws(() => configureMigration(payload(), output, { fileSystem: io }));
  assert.equal(fs.readFileSync(path.join(output, '.env'), 'utf8'), 'replacement-must-stay');
  assert.deepEqual(fs.readdirSync(output).sort(), ['.env', 'moved-import.env']);
});

test('new database passwords differ across independent imports and cannot reuse source secrets', t => {
  const first = directory(t);
  const second = directory(t);
  const input = payload();
  input.source.password = 'a'.repeat(64);
  let attempts = 0;
  configureMigration(input, first, { randomBytes: () => Buffer.from((++attempts === 1 ? 'a' : 'b').repeat(64), 'hex') });
  assert.equal(attempts, 2);
  configureMigration(payload(), second);
  const firstPassword = rawEnvironment(path.join(first, '.env.db')).POSTGRES_PASSWORD;
  const secondPassword = rawEnvironment(path.join(second, '.env.db')).POSTGRES_PASSWORD;
  assert.equal(firstPassword, 'b'.repeat(64));
  assert.notEqual(firstPassword, secondPassword);
});

test('CLI reports only file names, takes input through stdin, and refuses other output paths or excessive input', async t => {
  const temporary = directory(t);
  const input = payload();
  const encoded = Buffer.from(JSON.stringify(input)).toString('base64');
  const output = capture();
  const errors = capture();
  const code = await main({ args: ['/setup'], input: Readable.from([encoded]), output: output.stream,
    errorOutput: errors.stream, prepare: (parsed, directory) => {
      assert.equal(directory, '/setup');
      return configureMigration(parsed, temporary);
    } });
  assert.equal(code, 0);
  assert.equal(errors.value(), '');
  assert.match(output.value(), /Criado: \.env\.app/);
  for (const secret of [input.app.SESSION_SECRET, input.app.RESEND_API_KEY, input.source.password, encoded]) {
    assert.equal(output.value().includes(secret), false);
  }
  for (const options of [
    { args: ['/outside'], input: Readable.from([encoded]) },
    { args: ['/setup', 'extra'], input: Readable.from([encoded]) },
    { args: ['/setup'], input: Readable.from(['invalid-private-secret']) },
    { args: ['/setup'], input: Readable.from(['A'.repeat(32768), 'A'.repeat(32769)]) }
  ]) {
    const refusedOutput = capture();
    const refusedErrors = capture();
    assert.equal(await main({ ...options, output: refusedOutput.stream, errorOutput: refusedErrors.stream,
      prepare: () => assert.fail('invalid input cannot create files') }), 1);
    assert.equal(refusedOutput.value(), '');
    assert.ok(refusedErrors.value().length > 0);
    assert.equal(refusedErrors.value().includes('invalid-private-secret'), false);
    assert.equal(refusedErrors.value().includes(input.source.password), false);
  }
});
