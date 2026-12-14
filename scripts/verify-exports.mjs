import { execFileSync } from 'node:child_process';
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

// Verify external TypeScript consumer resolves package.json exports and plugin module augmentations.
const tmpDir = fs.mkdtempSync(path.join(root, '.tmp-verify-exports-'));
try {
  const pkgCopyDir = path.join(tmpDir, 'node_modules', 'paperkit');
  fs.mkdirSync(pkgCopyDir, { recursive: true });
  fs.copyFileSync(pkgPath, path.join(pkgCopyDir, 'package.json'));
  fs.cpSync(path.join(root, 'dist'), path.join(pkgCopyDir, 'dist'), { recursive: true });

  fs.writeFileSync(
    path.join(tmpDir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['consumer.ts'],
      },
      null,
      2,
    ),
  );

  fs.writeFileSync(
    path.join(tmpDir, 'consumer.ts'),
    [
      "import { createPaperEngine } from 'paperkit/core';",
      "import { shapesPlugin } from 'paperkit/plugins/shapes';",
      "import { historyPlugin } from 'paperkit/plugins/history';",
      "import { exportDocumentPdf, importDocumentPdf } from 'paperkit/export';",
      '',
      'export async function checkConsumer(): Promise<void> {',
      '  const engine = createPaperEngine();',
      '  engine.use(shapesPlugin());',
      '  engine.use(historyPlugin());',
      "  const node = engine.commands.execute('shapes.create', { shape: 'rect', width: 100, height: 50 });",
      "  const ok: boolean = engine.commands.execute('history.undo');",
      '  void node.shape;',
      '  void ok;',
      '  void exportDocumentPdf;',
      '  void importDocumentPdf;',
      '}',
      '',
    ].join('\n'),
  );

  const tscBin = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tscBin, '-p', path.join(tmpDir, 'tsconfig.json')], {
    cwd: tmpDir,
    stdio: 'pipe',
  });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(
  `Verified ${entries.length} subpath exports (JS + .d.ts + runtime import + external TS consumer).`,
);
