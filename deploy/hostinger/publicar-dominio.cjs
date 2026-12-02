'use strict';

const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const DOMAIN = 'sistema-igreja.tigertech.dev.br';
const EXISTING_DOMAIN = 'petcore.tigertech.dev.br';
const CONFIG = '/caddy/caddy.json';
const WORK = '/work';
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = message => { throw new Error(message); };

// Preserve durations and other JSON integers outside JavaScript's exact range.
function parseConfig(value) {
  try {
    return JSON.parse(value, (_key, item, context) => (
      typeof item === 'number' && Number.isInteger(item) && !Number.isSafeInteger(item)
        ? JSON.rawJSON(context.source) : item
    ));
  } catch {
    fail('A configuração recebida não é um JSON válido. Nada foi publicado.');
  }
}

function makeCandidate(original) {
  const c = parseConfig(JSON.stringify(original));
  const servers = c.apps?.http?.servers;
  const server = servers?.srv0;
  const policies = c.apps?.tls?.automation?.policies;
  if (!servers || Object.keys(servers).length !== 1 || !server
      || !isDeepStrictEqual(server.listen, [':443']) || !Array.isArray(server.routes)
      || !Array.isArray(policies) || policies.length !== 1
      || !isDeepStrictEqual(policies[0].subjects, [EXISTING_DOMAIN])
      || !Array.isArray(policies[0].issuers)
      || !policies[0].issuers.some(i => i.module === 'acme')) {
    fail('A estrutura do Caddy mudou desde a conferência. Interrompido para revisão.');
  }
  const automatic = server.automatic_https || {};
  if (automatic.disable || automatic.disable_certificates
      || automatic.skip?.includes(DOMAIN) || automatic.skip_certificates?.includes(DOMAIN)
      || server.tls_connection_policies?.length || policies[0].on_demand
      || c.admin?.disabled || c.admin?.config?.persist === false || c.admin?.config?.load) {
    fail('A configuração exige uma revisão adicional antes de incluir o domínio.');
  }
  const hosts = [];
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.host)) hosts.push(...value.host);
    Object.values(value).forEach(visit);
  }
  visit(server.routes);
  if (!hosts.includes(EXISTING_DOMAIN) || hosts.includes(DOMAIN)) {
    fail('O domínio existente não foi encontrado ou a igreja já está configurada.');
  }
  server.routes.unshift({
    match: [{ host: [DOMAIN] }],
    handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: 'sistema-igreja-app:3000' }] }],
    terminal: true,
  });
  policies[0].subjects.push(DOMAIN);
  return c;
}

function adminRequest(method, body, etag, connection = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Host: 'localhost:2019', Origin: 'http://localhost:2019' };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
      headers['If-Match'] = etag;
    }
    const q = http.request({
      hostname: '127.0.0.1', port: 2019, ...connection,
      path: '/config/', method, headers,
    }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) q.destroy(new Error('response limit'));
        else chunks.push(chunk);
      });
      response.on('error', () => reject(new Error('Resposta do Caddy interrompida.')));
      response.on('end', () => resolve({
        status: response.statusCode, etag: response.headers.etag,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    q.setTimeout(30000, () => q.destroy(new Error('timeout')));
    q.on('error', () => reject(new Error('Não foi possível consultar o Caddy local.')));
    q.end(body);
  });
}

async function activeConfig() {
  const r = await adminRequest('GET');
  if (r.status !== 200 || typeof r.etag !== 'string' || !/^"\/config\/ [a-f0-9]+"$/.test(r.etag)) {
    fail('O Caddy não forneceu uma configuração ativa com controle de versão.');
  }
  return { ...r, config: parseConfig(r.body) };
}

function readRegular(path) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) fail('Arquivo de configuração inesperado.');
    return { body: fs.readFileSync(fd, 'utf8'), stat };
  } finally { fs.closeSync(fd); }
}

function savePrivate(name, value) {
  fs.writeFileSync(`${WORK}/${name}`, value, { flag: 'wx', mode: 0o600 });
}

async function prepare() {
  const disk = readRegular(CONFIG);
  const active = await activeConfig();
  if (!isDeepStrictEqual(parseConfig(disk.body), active.config)) {
    fail('O arquivo de inicialização difere da configuração ativa. Interrompido para preservar ambos.');
  }
  const candidate = JSON.stringify(makeCandidate(active.config));
  savePrivate('original-disco.json', disk.body);
  savePrivate('original-ativo.json', active.body);
  savePrivate('candidato.json', candidate);
  savePrivate('estado.json', JSON.stringify({
    etag: active.etag, originalHash: hash(disk.body), candidateHash: hash(candidate),
    uid: disk.stat.uid, gid: disk.stat.gid, mode: disk.stat.mode & 0o777,
  }));
  console.log('Cópias privadas salvas. Candidato acrescenta somente o domínio da igreja e seu HTTPS.');
}

function persist(candidate, state) {
  if (hash(readRegular(CONFIG).body) !== state.originalHash) {
    fail('O arquivo de inicialização mudou. A rota está ativa, mas a persistência exige revisão.');
  }
  const temporary = `/caddy/.igreja-${crypto.randomBytes(8).toString('hex')}.tmp`;
  const fd = fs.openSync(temporary, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  try {
    fs.writeFileSync(fd, candidate);
    fs.fchownSync(fd, state.uid, state.gid);
    fs.fchmodSync(fd, state.mode);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  if (hash(readRegular(CONFIG).body) !== state.originalHash) {
    fs.unlinkSync(temporary);
    fail('Outra alteração no arquivo foi detectada. A persistência foi interrompida.');
  }
  fs.renameSync(temporary, CONFIG);
  const directory = fs.openSync('/caddy', fs.constants.O_RDONLY);
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}

async function apply() {
  const state = JSON.parse(readRegular(`${WORK}/estado.json`).body);
  const candidate = readRegular(`${WORK}/candidato.json`).body;
  const original = parseConfig(readRegular(`${WORK}/original-ativo.json`).body);
  if (hash(candidate) !== state.candidateHash
      || !isDeepStrictEqual(makeCandidate(original), parseConfig(candidate))) {
    fail('O candidato não corresponde à mudança preparada. Nada foi aplicado.');
  }
  const current = await activeConfig();
  if (current.etag !== state.etag || !isDeepStrictEqual(current.config, original)
      || hash(readRegular(CONFIG).body) !== state.originalHash) {
    fail('A configuração mudou depois da preparação. Nada foi aplicado.');
  }
  try {
    const r = await adminRequest('POST', candidate, state.etag);
    savePrivate('resposta-aplicacao.json', r.body);
    if (r.status !== 200) fail(`O Caddy recusou a aplicação (HTTP ${r.status}).`);
  } catch (error) {
    // A disconnected POST may already have succeeded. Read back before deciding.
    const readback = await activeConfig();
    if (!isDeepStrictEqual(readback.config, parseConfig(candidate))) throw error;
  }
  const applied = await activeConfig();
  if (!isDeepStrictEqual(applied.config, parseConfig(candidate))) {
    fail('A configuração ativa não corresponde ao candidato. Interrompido sem substituir outros estados.');
  }
  persist(candidate, state);
  const final = await activeConfig();
  if (!isDeepStrictEqual(final.config, parseConfig(candidate))
      || hash(readRegular(CONFIG).body) !== state.candidateHash) {
    fail('Uma alteração concorrente foi detectada após a persistência. Revise o ativo e o arquivo antes de continuar.');
  }
  savePrivate('aplicado.json', JSON.stringify({ etag: final.etag, hash: hash(candidate) }));
  console.log('Rota e HTTPS da igreja configurados. Configuração de inicialização preservada com a nova rota.');
}

if (require.main === module) {
  const operation = process.argv[2];
  (async () => {
    if (operation === 'preparar') await prepare();
    else if (operation === 'aplicar') await apply();
    else fail('Operação inválida. Use o script de publicação da VPS.');
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { DOMAIN, parseConfig, makeCandidate, adminRequest };
