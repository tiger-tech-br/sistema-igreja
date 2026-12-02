'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const original = fs.readFileSync(path.join(__dirname, '../deploy/hostinger/copiar-banco-final.sh'), 'utf8');
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/bash';

const mock = String.raw`
docker() {
  if [[ "$1" == inspect ]]; then
    case "$3" in
      '{{.Config.Image}}') printf 'postgres:18-bookworm\n' ;;
      *Mounts*) printf 'sistema-igreja_postgres_data\n' ;;
      '{{.State.Health.Status}}') printf 'healthy\n' ;;
      '{{.State.Running}}') cat "$MOCK_ROOT/app-state" ;;
      *) return 71 ;;
    esac
    return
  fi
  if [[ "$1" == run ]]; then
    local entry='' mount='' item next=''
    for item in "$@"; do
      if [[ "$next" == entry ]]; then entry="$item"; next=''; fi
      if [[ "$item" == --entrypoint ]]; then next=entry; fi
      if [[ "$item" == type=bind,source=*,target=/backup ]]; then mount="\${item#type=bind,source=}"; mount="\${mount%,target=/backup}"; fi
    done
    if [[ "$entry" == pg_dump ]]; then
      printf 'source-dump\n' >>"$MOCK_ROOT/events"
      [[ "$MOCK_MODE" != source-failure ]] || return 1
      printf 'SOURCE_DUMP' >"$mount/railway-final.dump"
    elif [[ "$entry" == psql ]]; then
      cat >/dev/null
      printf 'verified-manifest\n'
    else return 72; fi
    return
  fi
  [[ "$1" == compose ]] || return 73
  shift 7
  case "$1" in
    config) return 0 ;;
    ps) printf '%s-id\n' "$3" ;;
    stop) printf 'stop-app\n' >>"$MOCK_ROOT/events"; printf 'false\n' >"$MOCK_ROOT/app-state" ;;
    up)
      printf 'start-app\n' >>"$MOCK_ROOT/events"; printf 'true\n' >"$MOCK_ROOT/app-state"
      [[ "$MOCK_MODE" != health-failure ]] ;;
    exec)
      shift 3
      case "$1" in
        psql)
          if [[ "$*" == *--file=-* ]]; then
            cat >/dev/null
            if [[ "$MOCK_MODE" == manifest-mismatch ]]; then printf 'different-manifest\n'; else printf 'verified-manifest\n'; fi
          elif [[ "$*" == *pg_stat_activity* ]]; then
            if [[ "$MOCK_MODE" == other-sessions ]]; then printf '1\n'; else printf '0\n'; fi
          else printf 't\n'; fi ;;
        pg_dump) printf 'target-backup\n' >>"$MOCK_ROOT/events"; printf 'TARGET_DUMP' ;;
        pg_restore)
          local archive; archive="$(cat)"
          if [[ "$*" == *--list* ]]; then
            printf 'validate-%s\n' "$archive" >>"$MOCK_ROOT/events"
            [[ "$MOCK_MODE" != invalid-backup || "$archive" != TARGET_DUMP ]] || return 1
            printf 'archive-list\n'
          else
            [[ "$*" == *--single-transaction* && "$*" == *--exit-on-error* && "$*" == *--clean* ]] || return 74
            printf 'restore\n' >>"$MOCK_ROOT/events"
            [[ "$MOCK_MODE" != restore-failure ]]
          fi ;;
        *) return 75 ;;
      esac ;;
    *) return 76 ;;
  esac
}
flock() { return 0; }
hostname() { printf 'srv2162451\n'; }
export -f docker flock hostname
bash ./copy.sh "$@"
`.replace(/\\\$\{/g, '${');

function fixture(t, mode = 'success') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'igreja-final-copy-test-'));
  t.after(() => {
    const absolute = path.resolve(root);
    assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
    assert.match(path.basename(absolute), /^igreja-final-copy-test-/);
    assert.equal(fs.lstatSync(absolute).isSymbolicLink(), false);
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  const privateDirectory = path.join(root, '.migration-private');
  fs.mkdirSync(privateDirectory);
  for (const file of ['.env', '.env.app', '.env.db']) fs.writeFileSync(path.join(root, file), '');
  fs.writeFileSync(path.join(privateDirectory, 'source.env'), 'PGHOST=database.proxy.rlwy.net\nPGSSLMODE=require\n');
  fs.writeFileSync(path.join(privateDirectory, 'source.pgpass'), 'mock-unused-password');
  fs.writeFileSync(path.join(root, 'app-state'), 'true\n');
  fs.writeFileSync(path.join(root, 'events'), '');
  const expectedDirectory = spawnSync(bash, ['-c', 'pwd -P'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  const script = original.replace("expected_directory='/opt/tigertech/sistema-igreja/deploy/hostinger'", `expected_directory='${expectedDirectory}'`)
    .replace(/^\[\[ "\$EUID".*$/m, ': # Test harness does not need administrative access.')
    .replace(/^\[\[ -S \/var\/run\/docker.sock.*$/m, ': # Every Docker operation is a shell mock.');
  fs.writeFileSync(path.join(root, 'copy.sh'), script);
  fs.writeFileSync(path.join(root, 'harness.sh'), '#!/usr/bin/env bash\n' + mock);
  return {
    root, privateDirectory,
    run: (args = ['--origem-sem-gravacoes']) => spawnSync(bash, ['harness.sh', ...args], {
      cwd: root, encoding: 'utf8', env: { ...process.env, MOCK_ROOT: expectedDirectory, MOCK_MODE: mode }, timeout: 15000
    }),
    events: () => fs.readFileSync(path.join(root, 'events'), 'utf8').trim().split('\n').filter(Boolean),
    running: () => fs.readFileSync(path.join(root, 'app-state'), 'utf8').trim(),
    completed: () => fs.existsSync(path.join(privateDirectory, 'copia-final-concluida'))
  };
}

test('requires the explicit origin freeze flag before any Docker operation', t => {
  const setup = fixture(t);
  const result = setup.run([]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /--origem-sem-gravacoes/);
  assert.deepEqual(setup.events(), []);
});

test('backs up both databases before an atomic restore, then marks completion only after healthy startup', t => {
  const setup = fixture(t);
  const result = setup.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(setup.events(), ['source-dump', 'validate-SOURCE_DUMP', 'stop-app', 'target-backup', 'validate-TARGET_DUMP', 'restore', 'start-app']);
  assert.equal(setup.running(), 'true');
  assert.equal(setup.completed(), true);
  const backup = fs.readFileSync(path.join(setup.privateDirectory, 'copia-final-concluida'), 'utf8').trim();
  assert.match(backup, /\/backups\/final-/);
  const archives = fs.readdirSync(path.join(setup.privateDirectory, 'backups'));
  assert.equal(archives.length, 1);
  const files = fs.readdirSync(path.join(setup.privateDirectory, 'backups', archives[0]));
  assert.ok(files.includes('destino-anterior.dump.sha256'));
  assert.ok(files.includes('railway-final.dump.sha256'));
  const before = setup.events();
  assert.equal(setup.run().status, 1);
  assert.deepEqual(setup.events(), before);
});

test('a failed Railway dump leaves the destination app running and never restores', t => {
  const setup = fixture(t, 'source-failure');
  assert.equal(setup.run().status, 1);
  assert.deepEqual(setup.events(), ['source-dump']);
  assert.equal(setup.running(), 'true');
  assert.equal(setup.completed(), false);
});

for (const mode of ['invalid-backup', 'other-sessions', 'restore-failure', 'manifest-mismatch', 'health-failure']) {
  test(`${mode} keeps the app stopped and does not mark the final copy complete`, t => {
    const setup = fixture(t, mode);
    const result = setup.run();
    assert.equal(result.status, 1, result.stderr);
    assert.equal(setup.running(), 'false');
    assert.equal(setup.completed(), false);
    if (['invalid-backup', 'other-sessions'].includes(mode)) assert.equal(setup.events().includes('restore'), false);
    if (mode === 'health-failure') assert.deepEqual(setup.events().slice(-2), ['start-app', 'stop-app']);
    assert.match(result.stderr, /ficou parada/);
  });
}
