// The built program on the Node that runs this file (CI runs it on the oldest supported one): it says its version, and
// started with a token that the instance refuses it ends with that reason and writes nothing to standard output.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const program = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function run(args, env) {
  const child = spawn(process.execPath, [program, ...args], {
    env: { PATH: process.env.PATH ?? '', ...env },
    timeout: 30_000,
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (err += chunk));
  return new Promise((done) => child.on('close', (code) => done({ code, out, err })));
}

function check(label, passed, result) {
  if (passed) return;
  console.error(`${label}: exit ${result.code}\n${result.err}`);
  process.exit(1);
}

const version = await run(['--version'], {});
check(
  '--version',
  version.code === 0 && version.out === '' && /^\d+\.\d+\.\d+/.test(version.err),
  version,
);

const instance = createServer((request, response) => {
  request.resume();
  response.writeHead(401).end();
});
await new Promise((done) => instance.listen(0, '127.0.0.1', done));
const token = `trchp_${randomBytes(32).toString('base64url')}`;
const refused = await run([], {
  COMPANION_SERVER_URL: `http://127.0.0.1:${instance.address().port}`,
  COMPANION_TOKEN: token,
});
instance.close();
check(
  'refused token',
  refused.code === 1 &&
    refused.out === '' &&
    refused.err.includes('refused the token') &&
    !refused.err.includes(token),
  refused,
);

console.log(`Node ${process.version}: the built program starts.`);
