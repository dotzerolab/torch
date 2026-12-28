// The companion as one file that runs with Node alone, and as the package an instance serves: a manifest with no
// dependency and no script, the program, and the licences of what is built into it.
//
//   node build.mjs                 dist/cli.js, and companion.tgz beside the server bundle
//   node build.mjs --out <folder>  companion.tgz (and its work files) in <folder>
import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const HERE = at('.');
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));

async function bundle(outfile) {
  const { metafile } = await build({
    absWorkingDir: HERE,
    entryPoints: ['src/cli.ts'],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    metafile: true,
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    logLevel: 'warning',
  });
  await chmod(outfile, 0o755);
  return metafile;
}

/** The licence of every installed package that ended up in the program, with its own text. */
async function licences(metafile) {
  const folders = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const found = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (found) folders.add(resolve(HERE, found[1]));
  }
  const entries = [];
  for (const folder of folders) {
    const { name, version, license } = await json(join(folder, 'package.json'));
    const texts = [];
    for (const file of (await readdir(folder)).sort()) {
      if (/^(licen[sc]e|copying|notice)/i.test(file)) {
        texts.push((await readFile(join(folder, file), 'utf8')).trim());
      }
    }
    entries.push(`${name} ${version} (${license})\n\n${texts.join('\n\n')}`.trim());
  }
  return `Packages built into this program, with their licences.\n\n${entries.sort().join('\n\n---\n\n')}\n`;
}

async function pack(out, work) {
  const own = await json(at('package.json'));
  const { version } = await json(at('../../apps/server/package.json'));
  const staging = join(work, 'package');
  await mkdir(join(staging, 'dist'), { recursive: true });
  await mkdir(out, { recursive: true });
  const metafile = await bundle(join(staging, 'dist', 'cli.js'));
  const manifest = {
    name: own.name,
    version,
    private: true,
    license: own.license,
    type: own.type,
    bin: own.bin,
    engines: own.engines,
    files: ['dist/cli.js', 'NOTICE', 'THIRD_PARTY_LICENSES.txt'],
  };
  await writeFile(join(staging, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await copyFile(at('../../LICENSE'), join(staging, 'LICENSE'));
  await copyFile(at('../../NOTICE'), join(staging, 'NOTICE'));
  await writeFile(join(staging, 'THIRD_PARTY_LICENSES.txt'), await licences(metafile));

  const packed = execFileSync(
    'npm',
    ['pack', '--ignore-scripts', '--json', '--pack-destination', work],
    { cwd: staging, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const [{ filename }] = JSON.parse(packed.toString());
  // npm names a scoped package's file without the `@` and with a dash.
  const written = filename.replace('@', '').replace('/', '-');
  await copyFile(join(work, written), join(out, 'companion.tgz'));
}

const flag = process.argv.indexOf('--out');
if (flag > 0) {
  const out = resolve(process.argv[flag + 1]);
  await pack(out, join(out, 'work'));
} else {
  await mkdir(at('dist'), { recursive: true });
  await bundle(at('dist/cli.js'));
  await pack(at('../../apps/server/dist'), at('dist/pack'));
}
