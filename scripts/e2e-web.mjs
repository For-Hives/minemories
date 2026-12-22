import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runSmoke } from './smoke-web.mjs'

/**
 * Browser checks of the production build (apps/web/e2e/): the site as Railpack builds it, served by the production nginx
 * configuration, in front of a real local API (temporary SQLite and files, no S3, nothing sent outside).
 * Usage: `bun run web:e2e [Playwright arguments]`. Needs Docker and `bunx playwright install chromium` (from apps/web).
 * `E2E_SKIP_BUILD=1` reuses the last build made by this script.
 */
const root = fileURLToPath(new URL('../', import.meta.url))
const web = join(root, 'apps/web')
const api = join(root, 'apps/api')
// Always `localhost`: the session cookie, CORS and the smoke test's SEO host check all compare it as text.
const webOrigin = 'http://localhost:43180'
const apiOrigin = 'http://localhost:43101'
const container = 'minemories-e2e-web'
const nginxConfiguration = `${join(root, 'deploy/nginx.web.conf')}:/etc/nginx/conf.d/default.conf:ro,z`

function start(command, args, options) {
	const child = spawn(command, args, { cwd: root, stdio: 'inherit', ...options })
	const exited = new Promise((resolve, reject) => {
		child.once('error', reject)
		child.once('exit', code => resolve(code))
	})
	return { child, exited }
}
async function run(command, args, options) {
	const code = await start(command, args, options).exited
	if (code !== 0) throw new Error(`${command} ${args[0]} exited with code ${code}`)
}
async function waitFor(url, attempts = 60) {
	const ready = await fetch(url, { signal: AbortSignal.timeout(1000) }).then(
		response => response.ok,
		() => false
	)
	if (ready) return
	if (attempts === 1) throw new Error(`${url} did not become ready`)
	await new Promise(resolve => setTimeout(resolve, 500))
	return waitFor(url, attempts - 1)
}

/** The very command production runs, against the local API. */
async function build() {
	const railpack = JSON.parse(await readFile(join(root, 'railpack.web.json'), 'utf8'))
	const environment = {
		...process.env,
		VITE_API_URL: apiOrigin,
		VITE_SITE_URL: webOrigin,
		VITE_INSIGHT_WEBSITE_ID: 'off',
	}
	await run(railpack.steps.build.commands.join(' && '), [], { shell: true, env: environment })
}

async function smoke() {
	const results = await runSmoke({ base: webOrigin, indexable: true })
	const failed = results.filter(result => result.failures.length)
	for (const { path, failures } of failed) console.error(`FAIL ${path}: ${failures.join('; ')}`)
	if (failed.length) throw new Error(`${failed.length} smoke checks failed`)
	console.log(`${results.length} smoke checks passed`)
}

const secret = () => randomBytes(24).toString('hex')
const data = await mkdtemp(join(tmpdir(), 'minemories-e2e-'))
// A closed environment: a developer's own S3, OAuth or billing settings never reach this API.
const apiEnvironment = {
	PATH: process.env.PATH,
	HOME: process.env.HOME,
	API_PORT: new URL(apiOrigin).port,
	BETTER_AUTH_URL: apiOrigin,
	WEB_ORIGIN: webOrigin,
	BETTER_AUTH_SECRET: secret(),
	PAIRING_PEPPER: secret(),
	DATABASE_PATH: join(data, 'minemories.sqlite'),
	UPLOADS_PATH: join(data, 'uploads'),
	STORAGE_DRIVER: 'filesystem',
	LOCAL_OBJECTS_PATH: join(data, 'objects'),
	INSIGHT_UPSTREAM: 'off',
}
const testEnvironment = {
	...process.env,
	E2E_WEB_ORIGIN: webOrigin,
	E2E_API_ORIGIN: apiOrigin,
	E2E_PASSWORD: secret(),
	E2E_PLAYER_EMAIL: 'player@minemories.test',
	E2E_ADMIN_EMAIL: 'admin@minemories.test',
}
let server
try {
	if (!process.env.E2E_SKIP_BUILD) await build()
	await run('docker', ['run', '--rm', '-v', nginxConfiguration, 'nginx:alpine', 'nginx', '-t'])
	const files = `${join(web, 'dist')}:/usr/share/nginx/html:ro,z`
	const port = `127.0.0.1:${new URL(webOrigin).port}:80`
	await run('docker', [
		...['run', '--rm', '--detach', '--name', container, '--publish', port],
		...['-v', nginxConfiguration, '-v', files, 'nginx:alpine'],
	])
	server = start('bun', ['src/index.ts'], { cwd: api, env: apiEnvironment })
	await Promise.all([waitFor(webOrigin), waitFor(`${apiOrigin}/healthz`)])
	await smoke()
	await run('bun', ['e2e/seed.ts'], { cwd: web, env: testEnvironment })
	const promotion = ['src/admin-cli.ts', '--email', testEnvironment.E2E_ADMIN_EMAIL]
	await run('bun', promotion, { cwd: api, env: apiEnvironment })
	const tests = ['playwright', 'test', '--config', 'e2e/playwright.config.ts', ...process.argv.slice(2)]
	await run('bunx', tests, { cwd: web, env: testEnvironment })
} finally {
	server?.child.kill('SIGTERM')
	await server?.exited
	await start('docker', ['rm', '--force', container], { stdio: 'ignore' }).exited
	await rm(data, { recursive: true, force: true })
}
