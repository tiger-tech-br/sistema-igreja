'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_INPUT_BYTES = 64 * 1024;
const APP_FIELDS = ['SESSION_SECRET', 'PRIVACY_CONTROLLER', 'PRIVACY_EMAIL', 'RESEND_API_KEY',
  'EMAIL_FROM', 'LOGIN_MAX_ATTEMPTS', 'LOGIN_BLOCK_MINUTES'];
const SOURCE_FIELDS = ['host', 'port', 'user', 'password', 'database'];
const SSL_MODES = new Set(['require', 'verify-ca', 'verify-full']);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class ConfigurationError extends Error {}

function reject(message = 'Configuração privada inválida. Confira o arquivo de transferência.') {
  throw new ConfigurationError(message);
}

function record(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject();
  const allowed = new Set([...required, ...optional]);
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !allowed.has(key))) reject();
}

function text(value, { empty = false, max = 4096 } = {}) {
  if (typeof value !== 'string' || value.length > max || /[\r\n\0]/.test(value) || (!empty && !value.trim())) reject();
  return value;
}

function integer(value, maximum) {
  if (typeof value !== 'string' && typeof value !== 'number') reject();
  if (!/^[1-9]\d*$/.test(String(value))) reject();
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric) || numeric > maximum) reject();
  return String(value);
}

function validatePayload(payload) {
  record(payload, ['version', 'app', 'source']);
  if (payload.version !== 1) reject('Versão de configuração privada incompatível.');
  record(payload.app, APP_FIELDS);
  record(payload.source, SOURCE_FIELDS, ['sslmode']);

  const app = {};
  for (const field of APP_FIELDS) {
    app[field] = ['LOGIN_MAX_ATTEMPTS', 'LOGIN_BLOCK_MINUTES'].includes(field)
      ? integer(payload.app[field], field === 'LOGIN_MAX_ATTEMPTS' ? 1000 : 1440)
      : text(payload.app[field], { empty: ['RESEND_API_KEY', 'EMAIL_FROM'].includes(field) });
  }
  if (app.SESSION_SECRET.length < 32 || /troque|exemplo/i.test(app.SESSION_SECRET)) reject('Segredo de sessão inválido.');
  if (!EMAIL.test(app.PRIVACY_EMAIL)) reject('Contato de privacidade inválido.');
  if (app.EMAIL_FROM) {
    const address = app.EMAIL_FROM.trim().match(/<([^<>]+)>$/)?.[1] || app.EMAIL_FROM.trim();
    if (!EMAIL.test(address)) reject('Remetente de e-mail inválido.');
  }

  const source = {
    host: text(payload.source.host, { max: 253 }),
    port: integer(payload.source.port, 65535),
    user: text(payload.source.user, { max: 256 }),
    password: text(payload.source.password),
    database: text(payload.source.database, { max: 256 }),
    sslmode: Object.hasOwn(payload.source, 'sslmode') ? text(payload.source.sslmode, { max: 16 }) : 'require'
  };
  // A VPS precisa da conexão pública; railway.internal só resolve no provedor de origem.
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+proxy\.rlwy\.net$/.test(source.host)) reject('A origem deve usar a conexão pública do banco no Railway.');
  if (!SSL_MODES.has(source.sslmode)) reject('Modo SSL da origem inválido.');
  return { version: 1, app, source };
}

function decodePayload(encoded) {
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > MAX_INPUT_BYTES) reject();
  const input = encoded.trim();
  if (!input || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input)) reject();
  const decoded = Buffer.from(input, 'base64');
  if (decoded.toString('base64') !== input) reject();
  let payload;
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded)); } catch { reject(); }
  return validatePayload(payload);
}

function escapePgpass(value) {
  return text(value).replace(/\\/g, '\\\\').replace(/:/g, '\\:');
}

function absent(file, io) {
  try { io.lstatSync(file); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  reject('Já existe configuração neste destino. Nenhum arquivo foi substituído.');
}

function existingDirectory(directory, io) {
  const root = path.parse(directory).root;
  let current = root;
  for (const component of directory.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const state = io.lstatSync(current);
    if (!state.isDirectory() || state.isSymbolicLink()) reject('O destino deve ser um diretório existente, sem links simbólicos.');
  }
}

function configureMigration(payload, outputDirectory, { fileSystem = fs, randomBytes = crypto.randomBytes } = {}) {
  const { app, source } = validatePayload(payload);
  if (typeof outputDirectory !== 'string' || !outputDirectory) reject('Destino de configuração inválido.');
  const directory = path.resolve(outputDirectory);
  const privateDirectory = path.join(directory, '.migration-private');
  const files = ['.env', '.env.app', '.env.db', '.migration-private/source.env', '.migration-private/source.pgpass'];
  const created = [];
  let madePrivateDirectory = null;
  const io = fileSystem;

  let password;
  const previousSecrets = new Set([source.password, ...Object.values(app)]);
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = randomBytes(32).toString('hex');
    if (/^[a-f0-9]{64}$/.test(candidate) && !previousSecrets.has(candidate)) { password = candidate; break; }
  }
  if (!password) reject('Não foi possível gerar a senha exclusiva do novo banco.');

  const raw = entries => Object.entries(entries).map(([key, value]) => `${key}=${value}\n`).join('');
  const content = [
    'APP_IMAGE_TAG=local\n',
    raw({ ...app, DB_PASSWORD: password }),
    raw({ POSTGRES_DB: 'igreja', POSTGRES_USER: 'igreja', POSTGRES_PASSWORD: password }),
    raw({ PGHOST: source.host, PGPORT: source.port, PGUSER: source.user, PGDATABASE: source.database,
      PGSSLMODE: source.sslmode, PGCONNECT_TIMEOUT: '15', PGPASSFILE: '/run/secrets/source.pgpass' }),
    [source.host, source.port, source.database, source.user, source.password].map(escapePgpass).join(':') + '\n'
  ];

  try {
    existingDirectory(directory, io);
    absent(privateDirectory, io);
    for (const file of files) absent(path.join(directory, file), io);
    io.mkdirSync(privateDirectory, { mode: 0o700 });
    madePrivateDirectory = io.lstatSync(privateDirectory);
    if (!madePrivateDirectory.isDirectory() || madePrivateDirectory.isSymbolicLink()) reject('Destino privado inválido.');

    for (let index = 0; index < files.length; index++) {
      existingDirectory(path.dirname(path.join(directory, files[index])), io);
      const file = path.join(directory, files[index]);
      const flags = io.constants.O_WRONLY | io.constants.O_CREAT | io.constants.O_EXCL | (io.constants.O_NOFOLLOW || 0);
      const descriptor = io.openSync(file, flags, 0o600);
      const item = { file, identity: null };
      created.push(item);
      try {
        item.identity = io.lstatSync(file);
        if (!item.identity.isFile() || item.identity.isSymbolicLink()) {
          item.identity = null;
          reject('O arquivo privado foi substituído durante a criação.');
        }
        const descriptorIdentity = io.fstatSync(descriptor);
        if (item.identity.dev !== descriptorIdentity.dev || item.identity.ino !== descriptorIdentity.ino) {
          item.identity = descriptorIdentity;
          reject('O arquivo privado foi substituído durante a criação.');
        }
        item.identity = descriptorIdentity;
        io.fchmodSync(descriptor, 0o600);
        io.writeFileSync(descriptor, content[index], 'utf8');
        io.fsyncSync(descriptor);
      } catch (error) {
        // Uma falha transitória de metadados não deve deixar o descritor aberto.
        // Se o caminho mudou, preferir sempre a identidade do arquivo aberto.
        try { item.identity = io.fstatSync(descriptor); } catch { /* Usar a identidade já observada antes da falha. */ }
        throw error;
      } finally { io.closeSync(descriptor); }
    }
    return { created: files, privateDirectory: '.migration-private' };
  } catch (error) {
    // A remoção é limitada aos arquivos criados por esta execução, conferidos por identidade.
    for (const item of created.reverse()) {
      try {
        const state = io.lstatSync(item.file);
        if (item.identity && state.isFile() && !state.isSymbolicLink() && state.dev === item.identity.dev && state.ino === item.identity.ino) io.unlinkSync(item.file);
      } catch { /* Preservar qualquer item substituído ou inacessível. */ }
    }
    if (madePrivateDirectory) {
      try {
        const state = io.lstatSync(privateDirectory);
        if (state.isDirectory() && !state.isSymbolicLink() && state.dev === madePrivateDirectory.dev && state.ino === madePrivateDirectory.ino) io.rmdirSync(privateDirectory);
      } catch { /* Nunca remover recursivamente um diretório. */ }
    }
    if (error instanceof ConfigurationError) throw error;
    throw new ConfigurationError('Não foi possível criar a configuração privada. Confira o destino e suas permissões.');
  }
}

async function main({ args = process.argv.slice(2), input = process.stdin, output = process.stdout,
  errorOutput = process.stderr, prepare = configureMigration } = {}) {
  try {
    if (args.length > 1 || (args.length === 1 && args[0] !== '/setup')) reject('Execute a configuração somente no diretório montado /setup.');
    const chunks = [];
    let length = 0;
    for await (const chunk of input) {
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += part.length;
      if (length > MAX_INPUT_BYTES) reject();
      chunks.push(part);
    }
    const result = prepare(decodePayload(Buffer.concat(chunks).toString('utf8')), '/setup');
    output.write('Configuração privada criada. Nenhuma conexão ou inicialização foi realizada.\n');
    for (const file of result.created) output.write(`Criado: ${file}\n`);
    return 0;
  } catch (error) {
    errorOutput.write((error instanceof ConfigurationError ? error.message : 'Não foi possível preparar a configuração privada.') + '\n');
    return 1;
  }
}

if (require.main === module) main().then(code => { process.exitCode = code; });

module.exports = { validatePayload, decodePayload, configureMigration, escapePgpass, main };
