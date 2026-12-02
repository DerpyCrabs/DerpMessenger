import { rolldown } from '@voidzero-dev/vite-plus-core/rolldown';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const file = (name) => fileURLToPath(new URL(name, import.meta.url));
const build = await rolldown({
  input: file('runtime.ts'),
  platform: 'node',
  external: [/^node:/, /^effect(?:\/|$)/, /^@effect\//, /^@noble\//, 'fflate'],
});
try {
  await build.write({ file: file('../dist-server/runtime.mjs'), format: 'esm' });
} finally {
  await build.close();
}

await writeFile(
  file('../dist-server/runtime.d.mts'),
  'export {openTelegramAccount} from "../server/runtime.ts";\n',
);
