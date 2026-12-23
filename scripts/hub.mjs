import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { argv, cwd, env, exit } from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const NAME = 'slicc-tray-hub';
export const MIGRATIONS = [
  { tag: 'v1', new_sqlite_classes: ['SessionTrayDurableObject'] },
  { tag: 'v2-cloud-sessions', new_classes: ['CloudSessionsDurableObject'] },
  { tag: 'v3-webhook-homes', new_sqlite_classes: ['WebhookHomeDurableObject'] },
];
export const TARGETS = {
  production: { env: '', name: NAME, origin: 'https://www.sliccy.ai' },
  staging: {
    env: 'staging',
    name: `${NAME}-staging`,
    origin: `https://${NAME}-staging.minivelos.workers.dev`,
  },
};

const RELEASES = 'https://github.com/ai-ecoverse/slicc/releases/download';
const SOURCE = 'https://github.com/ai-ecoverse/slicc.git';
const SCHEMA = '../node_modules/wrangler/config-schema.json';
const SUMS = 'SHA256SUMS';
const LOCK = 'lock.json';
const MODULE = /\.(m?js|cjs|wasm)$/;
const FLAG = /^(base|floats\/[^/=]+)\/[^/=]+$/;
const bin = (name) => fileURLToPath(new URL(`../node_modules/.bin/${name}`, import.meta.url));
const ownConfig = fileURLToPath(new URL('../biome.json', import.meta.url));

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const say = (line) => console.log(`hub: ${line}`);

export function paths(root = cwd()) {
  const hub = join(root, 'hub');
  return {
    root,
    hub,
    lock: join(hub, 'vendor.json'),
    config: join(hub, 'wrangler.json'),
    deploy: join(hub, 'deploy.json'),
    vendor: join(hub, 'vendor'),
  };
}

export function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  const args = ['format', '--write', '--config-path', dirname(ownConfig), file];
  const run = spawnSync(bin('biome'), args, { encoding: 'utf8', cwd: dirname(file) });
  if (run.status !== 0) throw new Error(`biome could not format ${file}: ${run.stderr}`);
}

function outside(text, visit) {
  let out = '';
  let at = 0;
  while (at < text.length) {
    if (text[at] === '"') {
      let end = at + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      out += text.slice(at, end + 1);
      at = end + 1;
    } else {
      const [emit, next] = visit(text, at);
      out += emit;
      at = next;
    }
  }
  return out;
}

function uncomment(text, at) {
  if (text.startsWith('//', at)) {
    const end = text.indexOf('\n', at);
    return ['', end < 0 ? text.length : end];
  }
  if (text.startsWith('/*', at)) {
    const end = text.indexOf('*/', at + 2);
    return ['', end < 0 ? text.length : end + 2];
  }
  return [text[at], at + 1];
}

const TRAILING = /\s*[}\]]/y;

function untrail(text, at) {
  TRAILING.lastIndex = at + 1;
  return text[at] === ',' && TRAILING.test(text) ? ['', at + 1] : [text[at], at + 1];
}

export const jsonc = (text) => JSON.parse(outside(outside(text, uncomment), untrail));

export const scope = (config, target) => (target === 'production' ? config : config.env?.[target]);
const flagsOf = (config, target) => scope(config, target)?.vars?.FEATURE_FLAGS ?? {};

function flatten(value, prefix = '', out = new Map()) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, inner] of Object.entries(value))
      flatten(inner, prefix ? `${prefix}/${key}` : key, out);
  } else out.set(prefix, value);
  return out;
}

export function flagDiff(ours, release) {
  const a = flatten(ours ?? {});
  const b = flatten(release ?? {});
  return [...new Set([...a.keys(), ...b.keys()])]
    .sort()
    .filter((path) => !isDeepStrictEqual(a.get(path), b.get(path)))
    .map((path) => ({ path, ours: a.get(path) ?? null, release: b.get(path) ?? null }));
}

function overlay(flags, overrides) {
  const out = structuredClone(flags ?? {});
  for (const [path, value] of Object.entries(overrides)) {
    const keys = path.split('/');
    const last = keys.pop();
    let node = out;
    for (const key of keys) {
      node[key] ??= {};
      node = node[key];
    }
    node[last] = value;
  }
  return out;
}

export const overridesOf = (config, release, target) =>
  flagDiff(flagsOf(config, target), flagsOf(release, target)).map(
    ({ path, ours }) => `${path}=${ours ?? ''}`
  );

const recorded = (lock, target) =>
  Object.entries(lock.flags?.[target] ?? {})
    .map(([path, value]) => `${path}=${value}`)
    .sort();

function problems(release) {
  const found = [];
  if (release.name !== NAME) found.push(`its name is ${release.name}, not ${NAME}`);
  if (release.env?.staging?.name !== TARGETS.staging.name)
    found.push(`its staging environment isn't ${TARGETS.staging.name}`);
  if (!isDeepStrictEqual(release.migrations, MIGRATIONS))
    found.push(
      'its Durable Object migrations differ from v1, v2-cloud-sessions and v3-webhook-homes, and step 1 deploys no migration'
    );
  if (!release.main || !release.assets) found.push('it has no main or no assets');
  if (found.length > 0)
    throw new Error(`the release's wrangler config can't be deployed: ${found.join('; ')}`);
}

export function derive(release, { account, main = 'hub/index.js', assets = 'ui', flags = {} }) {
  problems(release);
  const config = {};
  for (const [key, value] of Object.entries(release)) {
    if (key === '$schema') continue;
    config[key] = structuredClone(value);
    if (key === 'name') config.account_id = account;
    if (key === 'main') {
      config.main = `vendor/${main}`;
      config.no_bundle = true;
      config.find_additional_modules = false;
    }
  }
  for (const target of ['production', ...Object.keys(config.env ?? {})]) {
    const part = scope(config, target);
    if (part.assets) part.assets.directory = `vendor/${assets}`;
    const overrides = flags[target] ?? {};
    if (Object.keys(overrides).length > 0) {
      part.vars ??= {};
      part.vars.FEATURE_FLAGS = overlay(part.vars.FEATURE_FLAGS, overrides);
    }
  }
  return { $schema: SCHEMA, ...config };
}

export function files(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const name = relative(base, full).split(sep).join('/');
    if (entry.isDirectory()) out.push(...files(full, base));
    else if (entry.isFile()) out.push(name);
    else throw new Error(`${name} in the release asset is neither a file nor a directory`);
  }
  return out.sort();
}

export function parseSums(text) {
  const sums = new Map();
  for (const line of text.split('\n').map((value) => value.replace(/\r$/, ''))) {
    if (line === '') continue;
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!match) throw new Error(`${SUMS} has a line it can't read: ${JSON.stringify(line)}`);
    const name = match[2].replace(/^\.\//, '');
    if (name.split('/').some((part) => part === '' || part === '.' || part === '..'))
      throw new Error(`${SUMS} names a path outside the asset: ${name}`);
    sums.set(name, match[1]);
  }
  return sums;
}

export function verify(dir, sums, skip = []) {
  const listed = new Set(sums.keys());
  const errors = [];
  for (const file of files(dir)) {
    if (skip.includes(file)) continue;
    const want = sums.get(file);
    if (!want) errors.push(`${file} is not in ${SUMS}`);
    else if (sha256(readFileSync(join(dir, file))) !== want)
      errors.push(`${file} doesn't match ${SUMS}`);
    listed.delete(file);
  }
  for (const file of listed) errors.push(`${file} is in ${SUMS} but missing`);
  if (errors.length > 0)
    throw new Error(`the files don't verify against ${SUMS}:\n${errors.slice(0, 20).join('\n')}`);
}

const MANIFEST = 'manifest.json';

export function readManifest(base, tag, commit) {
  const manifest = read(join(base, MANIFEST));
  const worker = manifest.workers?.[NAME];
  const found = [];
  if (manifest.schema !== 1) found.push(`its schema is ${manifest.schema}, not 1`);
  if (manifest.name !== NAME) found.push(`it names ${manifest.name}, not ${NAME}`);
  if (manifest.tag !== tag) found.push(`it is for ${manifest.tag}, not ${tag}`);
  if (manifest.commit !== commit)
    found.push(`its commit ${manifest.commit} isn't ${tag}'s ${commit}`);
  if (!['deploy', 'skip', 'off'].includes(manifest.gate))
    found.push(`its gate is ${manifest.gate}`);
  if (manifest.deployed !== (manifest.gate === 'deploy'))
    found.push('deployed contradicts its gate');
  if (!worker?.config || !worker?.main || !worker?.assets)
    found.push(`it has no config, main or assets for ${NAME}`);
  for (const path of [worker?.config, worker?.main, worker?.assets].filter(Boolean))
    if (
      !existsSync(join(base, path)) ||
      path.split('/').some((part) => part === '..' || part === '')
    )
      found.push(`${path} is not in the asset`);
  if (found.length > 0) throw new Error(`${MANIFEST} can't be used: ${found.join('; ')}`);
  return {
    config: worker.config,
    main: worker.main,
    assets: worker.assets,
    gate: manifest.gate,
    deployed: manifest.deployed,
    versionId: worker.versionId ?? null,
    wrangler: manifest.wrangler ?? null,
  };
}

function install(base, target, lock) {
  rmSync(target, { recursive: true, force: true });
  cpSync(base, target, { recursive: true });
  writeFileSync(join(target, LOCK), `${JSON.stringify(pinned(lock), null, 2)}\n`);
}

const pinned = ({ release, commit, asset }) => ({ release, commit, asset });

const assetName = (tag) => `${NAME}-${tag.replace(/^v/, '')}.tgz`;

async function obtain(tag, name, file) {
  if (file) return readFileSync(file);
  const url = `${env.SLICCY_AI_HUB_RELEASES ?? RELEASES}/${tag}/${name}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function unpack(bytes) {
  const dir = mkdtempSync(join(tmpdir(), 'sliccy-hub-'));
  writeFileSync(join(dir, 'asset.tgz'), bytes);
  mkdirSync(join(dir, 'files'));
  execFileSync('tar', ['-xzf', join(dir, 'asset.tgz'), '-C', join(dir, 'files')], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  return dir;
}

export function commitOf(tag) {
  const source = env.SLICCY_AI_HUB_SOURCE ?? SOURCE;
  const refs = execFileSync(
    'git',
    ['ls-remote', source, `refs/tags/${tag}`, `refs/tags/${tag}^{}`],
    {
      encoding: 'utf8',
    }
  );
  const lines = refs.trim().split('\n').filter(Boolean);
  const line = lines.find((value) => value.endsWith('^{}')) ?? lines[0];
  if (!line) throw new Error(`${source} has no tag ${tag}`);
  return line.split('\t')[0];
}

export function digestOf(p = paths()) {
  const hash = createHash('sha256');
  for (const file of [p.lock, p.config]) hash.update(readFileSync(file)).update('\0');
  return hash.digest('hex');
}

export function readDeploy(p = paths()) {
  return existsSync(p.deploy) ? read(p.deploy) : { staging: null, production: null };
}

function reset(p) {
  const digest = digestOf(p);
  const deploy = readDeploy(p);
  const next = { staging: deploy.staging ?? null, production: deploy.production ?? null };
  for (const target of ['staging', 'production']) {
    if (next[target] && next[target].digest !== digest) {
      say(
        `the ${target} approval was for ${next[target].digest.slice(0, 12)}; it is reset to null`
      );
      next[target] = null;
    }
  }
  writeJson(p.deploy, next);
  return digest;
}

function report(before, after, release) {
  for (const target of ['production', 'staging']) {
    for (const { path, ours, release: value } of flagDiff(
      flagsOf(before, target),
      flagsOf(after, target)
    ))
      say(`${target} flag ${path}: ${ours ?? '(unset)'} -> ${value ?? '(unset)'}`);
    for (const line of overridesOf(after, release, target))
      say(
        `${target} flag ${line} is an override; the release has ${flatten(flagsOf(release, target)).get(line.split('=')[0]) ?? '(unset)'}`
      );
  }
}

function prune(flags, release) {
  const out = {};
  for (const target of ['production', 'staging']) {
    const values = flatten(flagsOf(release, target));
    out[target] = {};
    for (const [path, value] of Object.entries(flags?.[target] ?? {})) {
      if (values.get(path) === value)
        say(`the ${target} override ${path}=${value} now matches the release; dropped`);
      else out[target][path] = value;
    }
  }
  return out;
}

const account = (root) => read(join(root, 'wrangler.json')).account_id;

async function artifacts(tag, name, bytes, file) {
  if (file) return say(`release-artifacts.json isn't checked for a local ${name}`);
  const url = `${env.SLICCY_AI_HUB_RELEASES ?? RELEASES}/${tag}/release-artifacts.json`;
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const listed = (await response.json()).hubBundle;
  if (listed?.fileName !== name || listed?.sha256 !== sha256(bytes))
    throw new Error(
      `${tag}'s release-artifacts.json lists ${JSON.stringify(listed ?? null)}, not ${name} ${sha256(bytes)}`
    );
}

function opened(bytes, tag, commit) {
  const unpacked = unpack(bytes);
  const base = join(unpacked, 'files');
  try {
    if (!existsSync(join(base, SUMS))) throw new Error(`the asset has no ${SUMS} at its root`);
    verify(base, parseSums(readFileSync(join(base, SUMS), 'utf8')), [SUMS]);
    return { unpacked, base, layout: readManifest(base, tag, commit) };
  } catch (error) {
    rmSync(unpacked, { recursive: true, force: true });
    throw error;
  }
}

function describe(tag, asset) {
  if (!asset) return 'without a release asset';
  const live = asset.deployed
    ? `it deployed ${NAME} as ${asset.versionId ?? 'a version wrangler did not report'}`
    : `it deployed nothing (gate ${asset.gate})`;
  const tool =
    asset.wrangler && asset.wrangler !== wranglerVersion()
      ? `, built with wrangler ${asset.wrangler}, not ${wranglerVersion()}`
      : '';
  return `${asset.name} ${asset.sha256}; ${live}${tool}`;
}

const wranglerVersion = () =>
  read(fileURLToPath(new URL('../node_modules/wrangler/package.json', import.meta.url))).version;

export async function vendor(root, tag, options = {}) {
  const p = paths(root);
  mkdirSync(p.hub, { recursive: true });
  const previous = existsSync(p.lock) ? read(p.lock) : null;
  const before = existsSync(p.config) ? read(p.config) : {};
  const commit = commitOf(tag);
  let release;
  let asset = null;
  let unpacked;
  try {
    if (options.fromConfig) release = jsonc(readFileSync(options.fromConfig, 'utf8'));
    else {
      const name = options.file ? basename(options.file) : assetName(tag);
      if (name !== assetName(tag))
        throw new Error(`the asset for ${tag} is ${assetName(tag)}, not ${name}`);
      const bytes = await obtain(tag, name, options.file);
      await artifacts(tag, name, bytes, options.file);
      const found = opened(bytes, tag, commit);
      unpacked = found.unpacked;
      const sums = sha256(readFileSync(join(found.base, SUMS)));
      asset = { name, sha256: sha256(bytes), sums, ...found.layout };
      release = jsonc(readFileSync(join(found.base, asset.config), 'utf8'));
    }
    const flags = prune(previous?.flags, release);
    const lock = { release: tag, commit, asset, flags };
    const config = derive(release, { account: account(root), ...asset, flags });
    if (asset) install(join(unpacked, 'files'), p.vendor, lock);
    writeJson(p.lock, lock);
    writeJson(p.config, config);
    report(before, config, release);
  } finally {
    if (unpacked) rmSync(unpacked, { recursive: true, force: true });
  }
  const digest = reset(p);
  say(`vendored ${tag} (${commit.slice(0, 12)}), ${describe(tag, asset)}; digest ${digest}`);
  return digest;
}

export async function fetchVendor(root = cwd(), { file } = {}) {
  const p = paths(root);
  const lock = read(p.lock);
  const { asset } = lock;
  if (!asset)
    throw new Error(
      `${lock.release} was vendored without a ${NAME} release asset, so there is nothing to fetch`
    );
  const bytes = await obtain(lock.release, asset.name, file);
  const got = sha256(bytes);
  if (got !== asset.sha256)
    throw new Error(
      `${asset.name} has SHA-256 ${got}, not ${asset.sha256} as hub/vendor.json pins`
    );
  const { unpacked, base, layout } = opened(bytes, lock.release, lock.commit);
  try {
    if (sha256(readFileSync(join(base, SUMS))) !== asset.sums)
      throw new Error(`${asset.name}'s ${SUMS} isn't the one hub/vendor.json pins`);
    const { name: _name, sha256: _sha256, sums: _sums, ...described } = asset;
    if (!isDeepStrictEqual(described, layout))
      throw new Error(`${asset.name}'s manifest.json isn't the one hub/vendor.json pins`);
    install(base, p.vendor, lock);
  } finally {
    rmSync(unpacked, { recursive: true, force: true });
  }
  say(`fetched ${asset.name} for ${lock.release} into hub/vendor and verified it`);
}

function differences(a, b, prefix = '') {
  if (isDeepStrictEqual(a, b)) return [];
  const plain = (value) => value && typeof value === 'object' && !Array.isArray(value);
  if (!plain(a) || !plain(b) || prefix.split('.').length > 3) return [prefix || '(the whole file)'];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) =>
    differences(a[key], b[key], prefix ? `${prefix}.${key}` : key)
  );
}

export function checkVendor(root = cwd()) {
  const p = paths(root);
  const lock = read(p.lock);
  if (!lock.asset) throw new Error(`${lock.release} was vendored without a ${NAME} release asset`);
  const fetched = join(p.vendor, LOCK);
  if (!existsSync(fetched) || !isDeepStrictEqual(pinned(read(fetched)), pinned(lock)))
    throw new Error('hub/vendor was not fetched for hub/vendor.json; run npm run hub -- fetch');
  verify(p.vendor, parseSums(readFileSync(join(p.vendor, SUMS), 'utf8')), [SUMS, LOCK]);
  const folder = dirname(lock.asset.main);
  const modules = files(join(p.vendor, folder)).filter((file) => MODULE.test(file));
  if (!isDeepStrictEqual(modules, [basename(lock.asset.main)]))
    throw new Error(
      `the bundle must be one module, ${lock.asset.main}, not ${modules.join(', ')} in ${folder}`
    );
  const release = jsonc(readFileSync(join(p.vendor, lock.asset.config), 'utf8'));
  const expected = derive(release, {
    account: account(root),
    ...lock.asset,
    flags: lock.flags,
  });
  const config = read(p.config);
  const drift = differences(config, expected);
  if (drift.length > 0)
    throw new Error(
      `hub/wrangler.json differs from ${lock.release}'s wrangler.jsonc beyond the planned changes, at ${drift.join(', ')}; run npm run hub -- vendor ${lock.release}`
    );
  return { lock, release, config };
}

export function dryRun(target, root = cwd()) {
  const p = paths(root);
  const lock = read(p.lock);
  const out = mkdtempSync(join(tmpdir(), 'sliccy-hub-dry-'));
  try {
    const clean = { ...env, WRANGLER_SEND_METRICS: 'false' };
    delete clean.CLOUDFLARE_API_TOKEN;
    delete clean.SLICCY_AI_DEPLOY_TOKEN;
    const args = [
      'deploy',
      '--dry-run',
      '--outdir',
      out,
      '--config',
      p.config,
      '--env',
      TARGETS[target].env,
    ];
    const run = spawnSync(bin('wrangler'), args, { encoding: 'utf8', cwd: p.hub, env: clean });
    if (run.status !== 0)
      throw new Error(`wrangler's ${target} dry run failed:\n${run.stderr}${run.stdout}`);
    const built = files(out).filter((file) => MODULE.test(file));
    const entry = basename(lock.asset.main);
    const vendored = readFileSync(join(p.vendor, lock.asset.main));
    if (
      !isDeepStrictEqual(built, [entry]) ||
      sha256(readFileSync(join(out, entry))) !== sha256(vendored)
    )
      throw new Error(
        `wrangler would upload ${built.join(', ')} for ${target}, not the vendored ${lock.asset.main} byte for byte`
      );
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

async function answer(fetcher, url, init) {
  const response = await fetcher(url, { redirect: 'manual', ...init });
  const body = Buffer.from(await response.arrayBuffer());
  return { status: response.status, body };
}

async function json(fetcher, url, init) {
  const { status, body } = await answer(fetcher, url, init);
  try {
    return { status, value: JSON.parse(body.toString('utf8')) };
  } catch {
    throw new Error(`${url} answered ${status} without JSON`);
  }
}

export async function probe(fetcher, origin, { flags, version, ui }) {
  const health = await json(fetcher, `${origin}/status`);
  if (health.status !== 200 || health.value.service !== NAME)
    throw new Error(`${origin}/status answered ${health.status}, not ${NAME}'s 200`);
  if (version && health.value.version !== version)
    throw new Error(`${origin}/status names version ${health.value.version}, not ${version}`);
  const answered = await json(fetcher, `${origin}/api/flags`);
  for (const [flag, value] of Object.entries(flags?.base ?? {}))
    if (answered.value.flags?.[flag] !== value)
      throw new Error(
        `${origin}/api/flags answers ${flag}=${answered.value.flags?.[flag]}, not ${value}`
      );
  const tray = await json(fetcher, `${origin}/tray`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  if (tray.status !== 201 || !tray.value.capabilities?.join?.url?.startsWith(`${origin}/join/`))
    throw new Error(`POST ${origin}/tray answered ${tray.status} without a join URL on ${origin}`);
  const asset = files(join(ui, 'assets')).find((file) => file.endsWith('.js'));
  if (!asset) return;
  const served = await answer(fetcher, `${origin}/assets/${asset}`);
  if (
    served.status !== 200 ||
    sha256(served.body) !== sha256(readFileSync(join(ui, 'assets', asset)))
  )
    throw new Error(`${origin}/assets/${asset} isn't the vendored file (status ${served.status})`);
}

export async function serving(origin, version, ms = Number(env.SLICCY_AI_EDGE_MS ?? 90000)) {
  const until = Date.now() + ms;
  let seen;
  while (Date.now() < until) {
    try {
      seen = (await json(fetch, `${origin}/status`, { signal: AbortSignal.timeout(10000) })).value
        .version;
      if (seen === version) return;
    } catch {
      seen = undefined;
    }
    await setTimeout(Math.max(0, Math.min(2000, until - Date.now())));
  }
  throw new Error(
    `${origin}/status still names ${seen ?? 'no version'}, not ${version}, after ${ms / 1000} s`
  );
}

export async function boot(target, root = cwd()) {
  const { Miniflare } = await import('miniflare');
  const p = paths(root);
  const config = read(p.config);
  const part = scope(config, target);
  const main = join(p.hub, config.main);
  const sqlite = new Set(config.migrations.flatMap((entry) => entry.new_sqlite_classes ?? []));
  const { name } = TARGETS[target];
  const objects = part.durable_objects.bindings;
  const worker = new Miniflare({
    enableDevRegistry: false,
    workers: [
      {
        config: {
          name,
          compatibilityDate: config.compatibility_date,
          compatibilityFlags: config.compatibility_flags,
          manifest: {
            mainModule: basename(main),
            modulesRoot: dirname(main),
            modules: { [basename(main)]: { type: 'esm', contents: readFileSync(main, 'utf8') } },
          },
          env: {
            ...Object.fromEntries(
              Object.entries(part.vars ?? {}).map(([key, value]) => [
                key,
                typeof value === 'string' ? { type: 'text', value } : { type: 'json', value },
              ])
            ),
            ...Object.fromEntries(
              part.r2_buckets.map((bucket) => [bucket.binding, { type: 'r2' }])
            ),
            ...Object.fromEntries(
              objects.map((binding) => [
                binding.name,
                { type: 'durable-object', worker: name, exportName: binding.class_name },
              ])
            ),
            [part.assets.binding]: { type: 'assets' },
          },
          exports: Object.fromEntries(
            objects.map((binding) => [
              binding.class_name,
              {
                type: 'durable-object',
                storage: sqlite.has(binding.class_name) ? 'sqlite' : 'legacy-kv',
              },
            ])
          ),
          assets: {
            directory: join(p.hub, part.assets.directory),
            hasUserWorker: true,
            runWorkerFirst: part.assets.run_worker_first === true,
            notFoundHandling: part.assets.not_found_handling,
          },
        },
      },
    ],
  });
  try {
    await probe((url, init) => worker.dispatchFetch(url, init), TARGETS[target].origin, {
      flags: part.vars?.FEATURE_FLAGS,
      ui: join(p.hub, part.assets.directory),
    });
  } finally {
    await worker.dispose();
  }
}

export async function check(root = cwd()) {
  checkVendor(root);
  for (const target of ['production', 'staging']) {
    dryRun(target, root);
    await boot(target, root);
  }
  say(`check: PASS ${read(paths(root).lock).release}, digest ${digestOf(paths(root))}`);
}

export function flag(root, target, path, value) {
  if (!TARGETS[target]) throw new Error(`the environment is production or staging, not ${target}`);
  if (!FLAG.test(path ?? ''))
    throw new Error(`a flag is base/<flag> or floats/<float>/<flag>, not ${path}`);
  if (!value || value.includes('='))
    throw new Error('give the value, or default to follow the release');
  const p = paths(root);
  const { lock, release } = checkVendor(root);
  const current = flatten(flagsOf(release, target)).get(path);
  const flags = structuredClone(lock.flags ?? {});
  flags[target] ??= {};
  if (value === 'default' || value === current) delete flags[target][path];
  else flags[target][path] = value;
  const next = { ...lock, flags };
  const before = read(p.config);
  const config = derive(release, { account: account(root), ...lock.asset, flags });
  writeJson(p.lock, next);
  writeJson(p.config, config);
  report(before, config, release);
  return reset(p);
}

export function approve(root, target, overrides = []) {
  if (!TARGETS[target]) throw new Error(`the environment is production or staging, not ${target}`);
  const p = paths(root);
  const lock = read(p.lock);
  if (!lock.asset)
    throw new Error(`${lock.release} has no ${NAME} release asset, so it can't be approved`);
  const digest = digestOf(p);
  const want = recorded(lock, target);
  if (!isDeepStrictEqual([...overrides].sort(), want))
    throw new Error(
      want.length > 0
        ? `hub/vendor.json overrides ${target}'s flags with ${want.join(' ')}; approve it by naming each with --override <path>=<value>`
        : `hub/vendor.json records no ${target} flag override, so --override ${overrides.join(' ')} approves nothing`
    );
  const deploy = readDeploy(p);
  if (target === 'production' && deploy.staging?.digest !== digest)
    throw new Error(
      'approve staging for the same digest first: production deploys only what staging runs'
    );
  const next = { staging: deploy.staging ?? null, production: deploy.production ?? null };
  next[target] = { release: lock.release, digest, overrides: want };
  writeJson(p.deploy, next);
  say(
    `approved ${lock.release} ${digest.slice(0, 12)} for ${target}${want.length ? ` with ${want.join(' ')}` : ''}`
  );
}

function status(root) {
  const p = paths(root);
  const lock = read(p.lock);
  say(
    `${lock.release} (${lock.commit}), ${lock.asset ? `${lock.asset.name} ${lock.asset.sha256}` : 'no release asset'}`
  );
  say(`digest ${digestOf(p)}`);
  const deploy = readDeploy(p);
  for (const target of ['staging', 'production']) {
    const approval = deploy[target];
    say(
      `${target}: ${approval ? `${approval.release} ${approval.digest.slice(0, 12)} overrides ${approval.overrides.join(' ') || 'none'}` : 'off'}`
    );
  }
}

const USAGE = `usage: npm run hub -- <command>
  vendor <tag> [--file <tgz>]
  vendor <tag> --from-config <wrangler.jsonc>
  fetch [--file <tgz>]
  check
  flag <production|staging> <base/<flag>|floats/<float>/<flag>> <value|default>
  approve <production|staging> [--override <path>=<value>]...
  stage <tag> [vendor options] [--override <path>=<value>]...
  status`;

export function options(args) {
  const named = { overrides: [] };
  const rest = [];
  const keys = { '--file': 'file', '--from-config': 'fromConfig' };
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at];
    if (arg === '--override') named.overrides.push(args[++at]);
    else if (keys[arg]) named[keys[arg]] = args[++at];
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}\n${USAGE}`);
    else rest.push(arg);
  }
  return { named, rest };
}

async function main(args) {
  const [command, ...more] = args;
  const { named, rest } = options(more);
  const root = cwd();
  const commands = {
    vendor: () => vendor(root, rest[0], named),
    fetch: () => fetchVendor(root, named),
    check: () => check(root),
    flag: () => flag(root, rest[0], rest[1], rest[2]),
    approve: () => approve(root, rest[0], named.overrides),
    stage: async () => {
      await vendor(root, rest[0], named);
      approve(root, 'staging', named.overrides);
    },
    status: () => status(root),
  };
  if (!commands[command] || (['vendor', 'stage'].includes(command) && !rest[0])) {
    console.error(USAGE);
    return 2;
  }
  await commands[command]();
  return 0;
}

if (import.meta.url === pathToFileURL(argv[1] ?? '').href) {
  try {
    exit(await main(argv.slice(2)));
  } catch (error) {
    console.error(`hub: ${error.message}`);
    exit(1);
  }
}
