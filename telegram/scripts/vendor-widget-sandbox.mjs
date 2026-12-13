import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { transform } from 'vite/rolldown/utils';
import { fileURLToPath } from 'node:url';

// Upstream is a private source workspace, not a published npm package.
const commit = 'd6f39f3bc9a126aa418a1ac74825d84d6144183e';
const project = fileURLToPath(new URL('..', import.meta.url));
const destination = path.join(project, 'vendor');
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'televecha-widget-'));
const run = (command, args, cwd = temporary) =>
  execFileSync(command, args, { cwd, stdio: 'pipe' }).toString().trim();
async function transpile(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await transpile(file);
    else if (file.endsWith('.ts') && !file.endsWith('.d.ts')) {
      const output = await transform(file, await fs.readFile(file, 'utf8'), {
        target: 'es2022',
        tsconfig: false,
      });
      if (output.errors.length) throw new AggregateError(output.errors, file);
      // Node ESM requires extensions even for upstream's extensionless relative imports.
      const code = output.code
        .replace(/\.ts(?=['"`])/gu, '.js')
        .replace(/(from ["'](?:\.\.?\/)+[\w/-]+)(?=["'])/gu, '$1.js');
      await fs.writeFile(file.slice(0, -3) + '.js', code);
      await fs.unlink(file);
    }
  }
}
try {
  run('git', ['init', '-q']);
  run('git', [
    'fetch',
    '--depth=1',
    'https://github.com/TelegramMessenger/widget-sandbox.git',
    commit,
  ]);
  run('git', ['checkout', '-q', '--detach', 'FETCH_HEAD']);
  if (run('git', ['rev-parse', 'HEAD']) !== commit) throw new Error('Unexpected upstream revision');
  run('git', ['apply', path.join(destination, 'widget-sandbox-rolldown.patch')]);
  const core = path.join(temporary, 'packages/core');
  await transpile(core);
  const manifestPath = path.join(core, 'package.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  for (const name of Object.keys(manifest.exports)) {
    manifest.exports[name] = manifest.exports[name].replace(/\.ts$/u, '.js');
  }
  manifest.dependencies['@telegram/widget-sandbox-quickjs'] = '0.32.0-fork';
  manifest.files = manifest.files.map((file) => (file === 'vite.ts' ? 'vite.js' : file));
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  await fs.mkdir(destination, { recursive: true });
  for (const directory of [core, path.join(temporary, 'packages/quickjs-wasm')]) {
    run('npm', ['pack', directory, '--ignore-scripts', '--pack-destination', destination]);
  }
  await fs.copyFile(
    path.join(temporary, 'THIRD_PARTY_NOTICES.md'),
    path.join(destination, 'widget-sandbox-THIRD_PARTY_NOTICES.md'),
  );
  console.info(
    `Packaged widget-sandbox ${manifest.version} (${commit}). Run npm install to refresh the lockfile.`,
  );
} finally {
  await fs.rm(temporary, { recursive: true, force: true });
}
