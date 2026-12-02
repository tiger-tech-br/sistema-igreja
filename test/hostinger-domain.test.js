'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { DOMAIN, parseConfig, makeCandidate, adminRequest } = require('../deploy/hostinger/publicar-dominio.cjs');

function originalConfig() {
  return {
    admin: { enforce_origin: true, origins: ['localhost:2019'] },
    apps: {
      http: { servers: { srv0: {
        listen: [':443'],
        routes: [{
          '@id': 'petcore', match: [{ host: ['petcore.tigertech.dev.br'], path: ['/api/*'] }],
          handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: 'petcore-api:4000' }] }],
        }],
      } } },
      tls: { automation: { policies: [{
        subjects: ['petcore.tigertech.dev.br'],
        issuers: [{ module: 'acme', ca: 'https://acme.example.test/directory', external_account: { key_id: 'keep-this', mac_key: 'private-example' } }],
      }] } },
    },
    logging: { logs: { default: { level: 'WARN' } } },
  };
}

test('domain candidate changes only its new exact-host route and TLS subject', () => {
  const original = originalConfig();
  const snapshot = JSON.stringify(original);
  const candidate = makeCandidate(original);
  assert.equal(JSON.stringify(original), snapshot);
  const route = candidate.apps.http.servers.srv0.routes.shift();
  assert.deepEqual(route, {
    match: [{ host: [DOMAIN] }],
    handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: 'sistema-igreja-app:3000' }] }],
    terminal: true,
  });
  assert.equal(candidate.apps.tls.automation.policies[0].subjects.pop(), DOMAIN);
  assert.deepEqual(candidate, original);
});

test('domain candidate preserves large numeric durations without rounding', () => {
  const text = JSON.stringify(originalConfig()).replace('"level":"WARN"', '"level":"WARN","duration":9007199254740993');
  const candidate = makeCandidate(parseConfig(text));
  assert.match(JSON.stringify(candidate), /"duration":9007199254740993(?:,|})/);
});

test('domain candidate refuses changed servers, existing domain and unsafe HTTPS settings', () => {
  const changes = [
    c => { c.apps.http.servers.extra = {}; },
    c => { c.apps.http.servers.srv0.listen = [':444']; },
    c => { c.apps.http.servers.srv0.routes[0].match[0].host.push(DOMAIN); },
    c => { c.apps.http.servers.srv0.automatic_https = { disable_certificates: true }; },
    c => { c.apps.http.servers.srv0.tls_connection_policies = [{ client_auth: {} }]; },
    c => { c.apps.tls.automation.policies[0].subjects.push('other.example.test'); },
    c => { c.apps.tls.automation.policies[0].on_demand = true; },
    c => { c.admin.config = { persist: false }; },
    c => { c.admin.config = { load: { module: 'http' } }; },
  ];
  for (const change of changes) {
    const c = originalConfig();
    change(c);
    assert.throws(() => makeCandidate(c));
  }
});

test('invalid configuration errors do not disclose their input', () => {
  assert.throws(() => parseConfig('{"secret":"private-example"'), error => !error.message.includes('private-example'));
});

test('admin request sends correct Host, Origin and exact If-Match without fetch headers', async t => {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push({ method: request.method, path: request.url, headers: request.headers, body });
      response.writeHead(200, { ETag: '"/config/ abc123"' });
      response.end('{}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const connection = { port: server.address().port };
  const get = await adminRequest('GET', undefined, undefined, connection);
  assert.equal(get.etag, '"/config/ abc123"');
  await adminRequest('POST', '{"apps":{}}', get.etag, connection);
  assert.equal(requests[0].headers.host, 'localhost:2019');
  assert.equal(requests[0].headers.origin, 'http://localhost:2019');
  assert.equal(requests[0].headers['sec-fetch-mode'], undefined);
  assert.equal(requests[1].headers['if-match'], get.etag);
  assert.equal(requests[1].path, '/config/');
  assert.equal(requests[1].body, '{"apps":{}}');
});
