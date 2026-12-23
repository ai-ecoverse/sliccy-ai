import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const IMPORTS = /(?:\bfrom|^import)\s*'([^']+)'/gm;
const TEXT = '/slicc-serve-bridge/preview-bridge.js';

const read = (name) => readFileSync(new URL(name, root), 'utf8');

function collect(modules, name, contents) {
  if (name.endsWith(TEXT)) {
    modules[name] = { type: 'text', contents };
    return;
  }
  modules[name] = { type: 'esm', contents };
  for (const [, specifier] of contents.matchAll(IMPORTS)) {
    const imported = posix.join(posix.dirname(name), specifier);
    if (!modules[imported]) collect(modules, imported, read(imported));
  }
}

export function manifest(mainModule, contents = read(mainModule)) {
  const modules = {};
  collect(modules, mainModule, contents);
  return { mainModule, modulesRoot: fileURLToPath(root), modules };
}
