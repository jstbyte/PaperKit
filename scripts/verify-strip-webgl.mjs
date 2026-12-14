import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const tmp = fs.mkdtempSync(path.join(root, '.tmp-strip-webgl-'));

function runBin(binName, args, cwd) {
  if (process.platform === 'win32') {
    const binPath = path.join(root, 'node_modules', '.bin', `${binName}.cmd`);
    execFileSync('cmd.exe', ['/d', '/s', '/c', binPath, ...args], {
      cwd,
      stdio: 'inherit',
    });
    return;
  }
  const binPath = path.join(root, 'node_modules', '.bin', binName);
  execFileSync(binPath, args, { cwd, stdio: 'inherit' });
}

try {
  for (const item of ['src', 'tests', 'tsconfig.json', 'vitest.config.ts', 'eslint.config.mjs']) {
    fs.cpSync(path.join(root, item), path.join(tmp, item), { recursive: true });
  }

  // Strip WebGL renderer completely
  fs.rmSync(path.join(tmp, 'src', 'renderers', 'webgl'), { recursive: true, force: true });
  fs.rmSync(path.join(tmp, 'tests', 'renderers', 'webgl-backend.test.ts'), { force: true });
  fs.rmSync(path.join(tmp, 'tests', 'gpu'), { recursive: true, force: true });

  // Remove ./webgl from package.json exports and tsdown.config.ts
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (pkg.exports && pkg.exports['./webgl']) {
    delete pkg.exports['./webgl'];
  }
  fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify(pkg, null, 2));

  const tsdownSrc = fs
    .readFileSync(path.join(root, 'tsdown.config.ts'), 'utf8')
    .replace(/\s*'renderers\/webgl\/index':\s*'src\/renderers\/webgl\/index\.ts',?\n?/, '\n');
  fs.writeFileSync(path.join(tmp, 'tsdown.config.ts'), tsdownSrc);

  runBin('tsc', ['--noEmit'], tmp);
  runBin('eslint', ['.'], tmp);
  runBin('tsdown', [], tmp);
  runBin('vitest', ['run'], tmp);

  console.log('WebGL strippability gate passed: zero coupling detected.');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
