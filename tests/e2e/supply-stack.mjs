// Starts a private stack for the Supply browser suite, runs it and stops what it started:
// a database pushed from the schema, the SYNTHETIC supplier, the API, the worker and a production
// build of the web app, all on 127.0.0.1. Demo mode only. Owner: ATLAS.
//
//   node tests/e2e/supply-stack.mjs [playwright arguments after --]
//     --api-port 4142 --web-port 3122 --synthetic-port 4141 --name atlas
//     --skip-build          reuse the API and web builds of the last run
//     --serve               start the stack and leave it up until .local/e2e-supply/stop exists
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Harness, root, sleep } from '../chaos/lib/harness.mjs';

const extra = process.argv.indexOf('--');
const playwrightArgs = extra < 0 ? [] : process.argv.splice(extra).slice(1);

const out = path.join(root, '.local', 'e2e-supply');
const stopFile = path.join(out, 'stop');
const webDir = path.join(root, 'apps', 'web');
const e2eDir = path.join(root, 'tests', 'e2e');

/** Operators for the second-factor spec: enrolment is permanent, so each project has its own. */
const PROJECTS = ['desktop-fa', 'desktop-en', 'mobile-fa', 'mobile-en'];

const h = new Harness('e2e-supply', {
  name: { type: 'string', default: 'atlas' },
  'api-port': { type: 'string', default: '4142' },
  'synthetic-port': { type: 'string', default: '4141' },
  'web-port': { type: 'string', default: '3122' },
  serve: { type: 'boolean', default: false },
});
const webPort = h.options['web-port'];
const webUrl = `http://localhost:${webPort}`;
const apiUrl = `http://localhost:${h.port}`;
const dist = `.next-${h.options.name}_e2e`;
// Migrations, not `db push`: the triggers and checks of the raw SQL are part of what is tested.
h.origin = webUrl;
Object.assign(h.env, {
  WEB_ORIGIN: webUrl,
  API_PUBLIC_URL: apiUrl,
  NEXT_PUBLIC_API_URL: apiUrl,
  NEXT_DIST_DIR: dist,
  NEXT_TELEMETRY_DISABLED: '1',
});

/** `next build` with its own distDir rewrites two tracked files; they are put back afterwards. */
function buildWeb() {
  if (h.options['skip-build'] && fs.existsSync(path.join(webDir, dist, 'BUILD_ID'))) return;
  const kept = ['next-env.d.ts', 'tsconfig.json'].map((file) => {
    const full = path.join(webDir, file);
    return [full, fs.readFileSync(full, 'utf8')];
  });
  try {
    const next = path.join(webDir, 'node_modules', 'next', 'dist', 'bin', 'next');
    h.required('web-build', [next, 'build'], webDir);
  } finally {
    for (const [file, text] of kept) fs.writeFileSync(file, text);
  }
}

function createOperators() {
  const operators = {};
  // The connection journeys enrol their own: an operator can be enrolled once per database.
  for (const key of [...PROJECTS, ...PROJECTS.map((project) => `connections-${project}`)]) {
    const email = `e2e-2fa-${key}@demo.muxai.test`;
    const password = `E2e!${crypto.randomUUID()}`;
    const result = spawnSync(
      process.execPath,
      [path.join(h.dist, 'create-operator.js'), '--email', email, '--additional'],
      { cwd: h.apiDir, env: h.env, input: `${password}\n`, encoding: 'utf8' },
    );
    if (result.status !== 0) throw new Error(`create-operator: ${result.stdout}${result.stderr}`);
    operators[key] = { email, password };
  }
  const file = path.join(out, 'operators.json');
  fs.writeFileSync(file, JSON.stringify(operators));
  return file;
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  fs.rmSync(stopFile, { force: true });
  // The connection journeys each take a customer workspace of their own.
  await h.prepare({ workspaces: 10, supply: true });
  buildWeb();
  const operatorsFile = createOperators();
  await h.startApi();
  await h.startWorker();
  const next = path.join(webDir, 'node_modules', 'next', 'dist', 'bin', 'next');
  h.spawnProcess('web', [next, 'start', '--hostname', '127.0.0.1', '--port', webPort], webDir);
  await h.waitFor('web ready', 90, async () => {
    if (!h.alive('web')) throw new Error('the web process exited; see web.log');
    return (await fetch(`http://127.0.0.1:${webPort}/en/sign-in`)).status === 200;
  });

  const env = {
    E2E_BASE_URL: webUrl,
    E2E_API_URL: apiUrl,
    E2E_CREDENTIALS_FILE: h.credentialsFile,
    E2E_OPERATORS_FILE: operatorsFile,
    E2E_DATASET_FILE: path.join(h.evidenceDir, `dataset-${h.options.name}.json`),
    E2E_DATABASE_URL: h.databaseUrl,
    E2E_SUPPLIER_URL: h.env.SYNTHETIC_SUPPLIER_URL,
    E2E_SUPPLIER_TOKEN: h.dotEnv.SYNTHETIC_SUPPLIER_CONTROL_TOKEN ?? '',
    E2E_SCREENSHOT_DIR: path.join(out, 'screenshots'),
  };
  // The URL holds the database password; the file is under the ignored .local folder.
  fs.writeFileSync(path.join(out, 'env.json'), JSON.stringify(env));
  h.note(`stack up: web ${webUrl}, API ${apiUrl}`);

  if (h.options.serve) {
    while (!fs.existsSync(stopFile) && h.alive('api') && h.alive('web')) await sleep(1000);
    return 0;
  }
  const cli = path.join(e2eDir, 'node_modules', '@playwright', 'test', 'cli.js');
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [cli, 'test', '--config', 'playwright.supply.config.ts', ...playwrightArgs],
      { cwd: e2eDir, env: { ...process.env, ...env }, stdio: 'inherit' },
    );
    child.once('exit', (code) => resolve(code ?? 1));
  });
}

let status = 2;
try {
  status = await main();
} catch (error) {
  console.error(`could not run: ${error instanceof Error ? error.message : error}`);
}
h.killAll();
await h.db?.end().catch(() => undefined);
h.note(`stack stopped, exit ${status}; logs in ${h.logDir}`);
process.exit(status);
