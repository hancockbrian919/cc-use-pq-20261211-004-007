import { copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { rollup } from 'rollup';

export async function build(destination = resolve('dist')) {
  const staging = destination + '.build-' + process.pid;
  await mkdir(staging, { recursive: true });
  const bundle = await rollup({ input: 'web/desk.js' });

  try {
    for (const mode of ['split', 'single']) {
      const dir = join(staging, mode);
      await mkdir(dir);
      await bundle.write({
        dir,
        format: 'esm',
        entryFileNames: 'desk.js',
        chunkFileNames: '[name]-[hash].js',
        inlineDynamicImports: mode === 'single'
      });
      await Promise.all(['index.html', 'station.css'].map(file =>
        copyFile(join('web', file), join(dir, file))));
    }
    await rm(destination, { recursive: true, force: true });
    await rename(staging, destination);
  } finally {
    await bundle.close();
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve('bench/build.js')) {
  await build();
}
