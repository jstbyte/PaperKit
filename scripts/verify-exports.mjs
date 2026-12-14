import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const pkgPath = path.join(root, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

const entries = Object.entries(pkg.exports ?? {});
if (entries.length === 0) {
  throw new Error('package.json has no exports entries');
}

for (const [subpath, target] of entries) {
  const importRel = typeof target === 'string' ? target : target.import;
  const typesRel = typeof target === 'string' ? null : target.types;

  if (!importRel) {
    throw new Error(`Export "${subpath}" missing "import" target`);
  }
  const importAbs = path.resolve(root, importRel);
  if (!fs.existsSync(importAbs)) {
    throw new Error(`Missing built JS file for "${subpath}": ${importRel}`);
  }
  if (typesRel) {
    const typesAbs = path.resolve(root, typesRel);
    if (!fs.existsSync(typesAbs)) {
      throw new Error(`Missing built .d.ts file for "${subpath}": ${typesRel}`);
    }
  }

  const mod = await import(pathToFileURL(importAbs).href);
  if (Object.keys(mod).length === 0) {
    throw new Error(`Export "${subpath}" resolved to an empty module`);
  }
}

console.log(`Verified ${entries.length} subpath exports (JS + .d.ts + runtime import).`);
