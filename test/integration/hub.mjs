import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { commit, initFixtureRepo } from '@ai-ecoverse/slicc-shared-web/testing';

export const script = new URL('../../scripts/hub.mjs', import.meta.url).pathname;
export const account = '155ec15a52a18a14801e04b019da5e5a';
export const MIGRATIONS = [
  { tag: 'v1', new_sqlite_classes: ['SessionTrayDurableObject'] },
  { tag: 'v2-cloud-sessions', new_classes: ['CloudSessionsDurableObject'] },
  { tag: 'v3-webhook-homes', new_sqlite_classes: ['WebhookHomeDurableObject'] },
];

const bundle = `class Base {
  constructor(state) {
    this.state = state;
  }
  async fetch() {
    return new Response('created');
  }
}
export class SessionTrayDurableObject extends Base {}
export class CloudSessionsDurableObject extends Base {}
export class WebhookHomeDurableObject extends Base {}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/status')
      return Response.json({ status: 'ok', service: 'slicc-tray-hub', version: env.CF_VERSION_METADATA?.id ?? 'unknown' });
    if (url.pathname === '/api/flags') return Response.json({ float: 'default', flags: env.FEATURE_FLAGS?.base ?? {} });
    if (url.pathname === '/tray' && request.method === 'POST') {
      await env.TRAY_HUB.get(env.TRAY_HUB.newUniqueId()).fetch('https://hub/create');
      return Response.json({ capabilities: { join: { url: url.origin + '/join/token' } } }, { status: 201 });
    }
    return env.ASSETS.fetch(request);
  },
};
`;

const bindings = [
  { name: 'TRAY_HUB', class_name: 'SessionTrayDurableObject' },
  { name: 'CLOUD_SESSIONS', class_name: 'CloudSessionsDurableObject' },
  { name: 'WEBHOOK_HOMES', class_name: 'WebhookHomeDurableObject' },
];
const assets = {
  directory: '../../dist/ui/',
  binding: 'ASSETS',
  run_worker_first: true,
  not_found_handling: 'single-page-application',
};
const buckets = (archive) => [
  { binding: 'ASSET_ARCHIVE', bucket_name: archive },
  { binding: 'PREVIEW_STORAGE', bucket_name: 'sliccy-now-basic-storage' },
];
const flags = (extra) => ({
  base: { 'compact-on-idle': 'on', 'live-model-catalog': 'on', ...extra },
  floats: { standalone: {}, cherry: { 'experimental-settings': 'off' } },
});

export function sixConfig({ production = {}, staging = {}, migrations = MIGRATIONS } = {}) {
  const config = {
    $schema: 'node_modules/wrangler/config-schema.json',
    name: 'slicc-tray-hub',
    main: 'src/index.ts',
    compatibility_date: '2026-03-11',
    compatibility_flags: ['nodejs_compat'],
    workers_dev: true,
    observability: { enabled: true, head_sampling_rate: 1, logs: { invocation_logs: false } },
    assets,
    r2_buckets: buckets('slicc-asset-archive'),
    version_metadata: { binding: 'CF_VERSION_METADATA' },
    routes: [
      { pattern: 'www.sliccy.ai/*', zone_name: 'sliccy.ai' },
      { pattern: 'sliccy.ai/*', zone_name: 'sliccy.ai' },
    ],
    vars: {
      IMS_RELAY_URL: 'https://www.sliccy.ai/auth/callback',
      GITHUB_CLIENT_ID: 'Ov23li6DZA5dPBZIaqFS',
      FEATURE_FLAGS: flags(production),
    },
    durable_objects: { bindings },
    migrations,
    env: {
      staging: {
        name: 'slicc-tray-hub-staging',
        workers_dev: true,
        assets,
        r2_buckets: buckets('slicc-asset-archive-staging'),
        version_metadata: { binding: 'CF_VERSION_METADATA' },
        routes: [],
        vars: {
          IMS_RELAY_URL: 'https://www.sliccy.ai/auth/callback',
          GITHUB_CLIENT_ID: 'Ov23liUe1b3b6GDjPGz4',
          FEATURE_FLAGS: flags(staging),
        },
        durable_objects: { bindings },
      },
    },
  };
  return JSON.stringify(config, null, 2)
    .replace('{\n', '{\n  // the hub "//" keeps its comments, like https://www.sliccy.ai\n')
    .replace(/\n}$/, ',\n  /* and a trailing comma */\n}\n');
}

function files(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true }))
    if (entry.isFile())
      out.push(relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'));
  return out.sort();
}

const put = (file, text) => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
};

export const head = (dir) =>
  execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

export function asset(
  dir,
  {
    version = '6.999.0',
    config = sixConfig(),
    tamper,
    ui = 'app',
    commit,
    gate = 'deploy',
    versionId = 'six-prod',
    manifest = {},
  } = {}
) {
  const root = join(dir, `files-${version}`);
  rmSync(root, { recursive: true, force: true });
  put(join(root, 'hub', 'index.js'), bundle);
  put(join(root, 'hub', 'index.js.map'), '{}');
  put(
    join(root, 'hub', 'README.md'),
    'This folder contains the built output assets for the worker "slicc-tray-hub".\n'
  );
  put(
    join(root, 'preview', 'preview-worker.js'),
    'export default { fetch: () => new Response("p") };\n'
  );
  put(
    join(root, 'preview', 'README.md'),
    'This folder contains the built output assets for the worker "slicc-preview".\n'
  );
  put(join(root, 'wrangler.jsonc'), config);
  put(
    join(root, 'wrangler-preview.jsonc'),
    '{ "name": "slicc-preview", "main": "src/preview-worker.ts" }\n'
  );
  put(join(root, 'ui', 'index.html'), `<!doctype html><title>${ui}</title>\n`);
  put(join(root, 'ui', 'assets', `${ui}-Ab12Cd34.js`), `export const ui = '${ui}';\n`);
  put(join(root, 'ui', '.vite', 'manifest.json'), '{}\n');
  put(join(root, 'ui', 'logos', 'Sliccy Logo.svg'), '<svg/>\n');
  const deployed = gate === 'deploy';
  const document = {
    schema: 1,
    name: 'slicc-tray-hub',
    version,
    tag: `v${version}`,
    commit,
    wrangler: '4.168.0',
    deployed,
    gate,
    workers: {
      'slicc-tray-hub': {
        config: 'wrangler.jsonc',
        main: 'hub/index.js',
        assets: 'ui',
        versionId: deployed ? versionId : null,
      },
      'slicc-preview': {
        config: 'wrangler-preview.jsonc',
        main: 'preview/preview-worker.js',
        versionId: null,
      },
    },
    ...manifest,
  };
  put(join(root, 'manifest.json'), `${JSON.stringify(document, null, 2)}\n`);
  const sums = files(root).map(
    (file) =>
      `${createHash('sha256')
        .update(readFileSync(join(root, file)))
        .digest('hex')}  ${file}`
  );
  writeFileSync(join(root, 'SHA256SUMS'), `${sums.join('\n')}\n`);
  tamper?.(root);
  const tgz = join(dir, `slicc-tray-hub-${version}.tgz`);
  execFileSync('tar', ['-czf', tgz, '-C', root, ...readdirSync(root)]);
  return tgz;
}

export function source(tags) {
  const dir = mkdtempSync(join(tmpdir(), 'sliccy-hub-source-'));
  initFixtureRepo(dir, { hooks: false });
  commit(dir, 'six');
  for (const tag of tags) execFileSync('git', ['tag', tag], { cwd: dir });
  return dir;
}

export function project(dir) {
  mkdirSync(join(dir, 'hub'), { recursive: true });
  writeFileSync(
    join(dir, 'wrangler.json'),
    `${JSON.stringify({ name: 'sliccy-ai', account_id: account })}\n`
  );
  writeFileSync(join(dir, '.gitignore'), 'hub/vendor/\n');
  return dir;
}
