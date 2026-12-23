import { Database } from 'bun:sqlite'
import { afterAll, expect, setDefaultTimeout, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { minimalGlb } from './test-support/glb-fixture'

// The API starts with the command of the production image and gets SIGTERM as Docker sends it: to that first process
// only. Coolify kills the container after 30 s, so an exit code of 0 means the API stopped by itself in time.
const repository = resolve(import.meta.dir, '../../..')
const { startCommand } = JSON.parse(readFileSync(join(repository, 'railpack.api.json'), 'utf8')).deploy as {
	startCommand: string
}
const COOLIFY_KILL_MS = 30_000
setDefaultTimeout(180_000)

const directory = mkdtempSync(join(tmpdir(), 'minemories-shutdown-'))
const running = new Set<number>()
function killGroup(pid: number) {
	try {
		process.kill(-pid, 'SIGKILL')
	} catch {
		// Already gone.
	}
}
afterAll(() => {
	for (const pid of running) killGroup(pid)
	rmSync(directory, { recursive: true, force: true })
})

function freePort(): number {
	const reservation = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
	const port = reservation.port
	reservation.stop(true)
	if (port === undefined) throw new Error('Shutdown fixture did not allocate a TCP port')
	return port
}

function environment(name: string, overrides: Record<string, string> = {}): Record<string, string> {
	return {
		PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
		BETTER_AUTH_SECRET: 'shutdown-fixture-auth-secret-with-at-least-32-characters',
		PAIRING_PEPPER: 'shutdown-fixture-pairing-pepper-with-at-least-32-characters',
		BETTER_AUTH_URL: 'https://api.example.test',
		WEB_ORIGIN: 'https://example.test',
		API_PORT: String(freePort()),
		DATABASE_PATH: join(directory, name, 'db.sqlite'),
		UPLOADS_PATH: join(directory, name, 'uploads'),
		STORAGE_DRIVER: 'filesystem',
		LOCAL_OBJECTS_PATH: join(directory, name, 'objects'),
		...overrides,
	}
}

async function start(env: Record<string, string>) {
	const child = Bun.spawn(['/bin/bash', '-c', startCommand], {
		cwd: repository,
		env,
		stdout: 'ignore',
		stderr: 'ignore',
		detached: true,
	})
	running.add(child.pid)
	const deadline = Date.now() + 30_000
	while (Date.now() < deadline) {
		// biome-ignore lint/performance/noAwaitInLoops: polls until the API answers.
		const health = await fetch(`http://127.0.0.1:${env.API_PORT}/healthz`).catch(() => null)
		if (health?.ok) return child
		await Bun.sleep(50)
	}
	throw new Error('The API did not start')
}

/** What `docker stop --time 30` does. */
async function stop(child: Bun.Subprocess) {
	const started = Date.now()
	let killed = false
	const kill = setTimeout(() => {
		killed = true
		killGroup(child.pid)
	}, COOLIFY_KILL_MS)
	child.kill('SIGTERM')
	const code = await child.exited
	clearTimeout(kill)
	killGroup(child.pid)
	running.delete(child.pid)
	return { code, killed, seconds: (Date.now() - started) / 1000 }
}

/** A paired device, created before the API starts. */
async function pairedToken(env: Record<string, string>): Promise<string> {
	const source = `const { createPairingCode, exchangePairingCode } = await import(${JSON.stringify(join(import.meta.dir, 'pairing.ts'))});
		console.log(exchangePairingCode(createPairingCode('owner').code, 'Fixture').deviceToken); process.exit(0)`
	const child = Bun.spawn([process.execPath, '--no-env-file', '--eval', source], { env, stdout: 'pipe' })
	return (await new Response(child.stdout).text()).trim()
}

function client(env: Record<string, string>, token: string, bytes: Buffer, id: string) {
	const base = `http://127.0.0.1:${env.API_PORT}/api/mod/uploads`
	const authorization = `Bearer ${token}`
	const sha256 = createHash('sha256').update(bytes).digest('hex')
	return {
		initialize: () =>
			fetch(base, {
				method: 'POST',
				headers: { authorization, 'content-type': 'application/json' },
				body: JSON.stringify({ id, size: bytes.length, sha256, metadata: { worldName: 'Shutdown' } }),
			}),
		complete: () => fetch(`${base}/${id}/complete`, { method: 'POST', headers: { authorization } }),
		/** A chunk whose body the test sends by itself; `status` is null when the connection was cut. */
		chunk() {
			const { promise: status, resolve: settle } = Promise.withResolvers<number | null>()
			const request = httpRequest(`${base}/${id}`, {
				method: 'PUT',
				agent: false,
				headers: {
					authorization,
					'content-type': 'application/octet-stream',
					'content-length': bytes.length,
					'upload-offset': '0',
				},
			})
			request.on('response', response => settle(response.resume().statusCode ?? null))
			request.on('error', () => settle(null))
			return { request, status }
		},
	}
}

function inspect(env: Record<string, string>) {
	const database = new Database(env.DATABASE_PATH, { readonly: true })
	try {
		return {
			integrity: (database.query('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check,
			uploads: database.query('SELECT received, completed FROM mod_uploads').all(),
			memories: database.query('SELECT id FROM memories').all(),
		}
	} finally {
		database.close()
	}
}

test('an idle API stops at once and closes SQLite', async () => {
	const env = environment('idle')
	const child = await start(env)
	const outcome = await stop(child)
	expect(outcome).toMatchObject({ code: 0, killed: false })
	expect(outcome.seconds).toBeLessThan(15)
	// SQLite removes its write-ahead log when the last connection closes.
	expect(existsSync(`${env.DATABASE_PATH}-wal`)).toBe(false)
})

test('a password reset email still on its way is sent', async () => {
	const received: string[] = []
	const resend = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		async fetch(request) {
			received.push(((await request.json()) as { to: string[] }).to.join())
			return Response.json({ id: 'fixture' })
		},
	})
	try {
		// The API answers before Resend does. The preload sends the email here, over a connection that takes a second.
		const slowResend = join(directory, 'slow-resend.ts')
		writeFileSync(
			slowResend,
			`const real = globalThis.fetch
			globalThis.fetch = Object.assign(async (input, init) => {
				if (String(input) !== 'https://api.resend.com/emails') return real(input, init)
				await Bun.sleep(1000)
				return real(${JSON.stringify(resend.url.toString())}, init)
			}, real)`
		)
		const env = environment('reset-email', {
			RESEND_API_KEY: 'shutdown-fixture-key',
			MAIL_FROM: 'Minemories <fixture@example.test>',
			BUN_OPTIONS: `--preload=${slowResend}`,
		})
		const child = await start(env)
		const email = 'player@example.test'
		// Production refuses sign-up without Turnstile, so the account is written directly.
		const database = new Database(env.DATABASE_PATH)
		database
			.query('INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)')
			.run('player', 'Player', email, new Date().toISOString(), new Date().toISOString())
		database.close()
		const reset = await fetch(`http://127.0.0.1:${env.API_PORT}/api/auth/request-password-reset`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', origin: 'https://example.test' },
			body: JSON.stringify({ email, redirectTo: 'https://example.test/reset' }),
		})
		expect(reset.status).toBe(200)
		expect(received).toEqual([])
		expect(await stop(child)).toMatchObject({ code: 0, killed: false })
		expect(received).toEqual([email])
	} finally {
		resend.stop(true)
	}
})

test('a chunk being sent is finished and other visitors are still answered', async () => {
	const env = environment('chunk')
	const bytes = minimalGlb(Buffer.alloc(1024 * 1024))
	const upload = client(env, await pairedToken(env), bytes, randomUUID())
	const child = await start(env)
	expect((await upload.initialize()).status).toBe(201)
	const { request, status } = upload.chunk()
	request.write(bytes.subarray(0, 100_000))
	await Bun.sleep(300)
	const stopped = stop(child)
	await Bun.sleep(1500)
	// The proxy still sends requests to this container.
	expect((await fetch(`http://127.0.0.1:${env.API_PORT}/healthz`)).status).toBe(200)
	request.end(bytes.subarray(100_000))
	expect(await status).toBe(200)
	expect(await stopped).toMatchObject({ code: 0, killed: false })
	expect(inspect(env)).toEqual({
		integrity: 'ok',
		uploads: [{ received: bytes.length, completed: 0 }],
		memories: [],
	})
})

test.concurrent('a chunk slower than the time limit is dropped whole, then sent again', async () => {
	const env = environment('slow-chunk')
	const bytes = minimalGlb(Buffer.alloc(1024 * 1024))
	const id = randomUUID()
	const upload = client(env, await pairedToken(env), bytes, id)
	const child = await start(env)
	expect((await upload.initialize()).status).toBe(201)
	const slow = upload.chunk()
	let sent = 0
	// 25 kB/s outlasts the limit; Bun closes a connection that stays silent, or nearly, for 10 s.
	const drip = setInterval(() => {
		slow.request.write(bytes.subarray(sent, sent + 5000))
		sent += 5000
	}, 200)
	await Bun.sleep(300)
	const outcome = await stop(child)
	clearInterval(drip)
	expect(outcome).toMatchObject({ code: 0, killed: false })
	// Bun's own timeout would end it sooner: the limit did.
	expect(outcome.seconds).toBeGreaterThan(20)
	expect(await slow.status).toBeNull()
	expect(inspect(env)).toEqual({ integrity: 'ok', uploads: [{ received: 0, completed: 0 }], memories: [] })

	const next = await start(env)
	const again = upload.chunk()
	again.request.end(bytes)
	expect(await again.status).toBe(200)
	expect((await upload.complete()).status).toBe(201)
	expect(await stop(next)).toMatchObject({ code: 0, killed: false })
	expect(inspect(env)).toEqual({
		integrity: 'ok',
		uploads: [{ received: bytes.length, completed: 1 }],
		memories: [{ id }],
	})
})

test.concurrent('a capture cut while it goes to S3 is stored once when the mod tries again', async () => {
	const stored = new Map<string, number>()
	const entered = Promise.withResolvers<void>()
	let answering = false
	const storage = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		idleTimeout: 120,
		async fetch(request) {
			const url = new URL(request.url)
			if (request.method === 'HEAD') return new Response(null)
			if (url.searchParams.has('uploads'))
				return new Response('<ListMultipartUploadsResult/>', { headers: { 'content-type': 'application/xml' } })
			if (request.method !== 'PUT') return new Response(null, { status: 204 })
			const size = (await request.arrayBuffer()).byteLength
			entered.resolve()
			if (!answering) await new Promise(() => undefined)
			stored.set(url.pathname, size)
			return new Response(null, { headers: { etag: '"fixture"' } })
		},
	})
	try {
		const env = environment('s3', {
			STORAGE_DRIVER: 's3',
			S3_ENDPOINT: storage.url.toString(),
			S3_BUCKET: 'private-fixture',
			S3_REGION: 'auto',
			S3_ACCESS_KEY: 'shutdown-fixture-key',
			S3_SECRET_KEY: 'shutdown-fixture-secret',
			COLD_STORAGE_PROVIDER: 'off',
		})
		const bytes = minimalGlb(Buffer.alloc(64 * 1024))
		const id = randomUUID()
		const upload = client(env, await pairedToken(env), bytes, id)
		const child = await start(env)
		expect((await upload.initialize()).status).toBe(201)
		const chunk = upload.chunk()
		chunk.request.end(bytes)
		expect(await chunk.status).toBe(200)
		const cut = upload.complete().catch(() => null)
		await entered.promise
		expect(await stop(child)).toMatchObject({ code: 0, killed: false })
		expect(await cut).toBeNull()
		expect(inspect(env)).toEqual({
			integrity: 'ok',
			uploads: [{ received: bytes.length, completed: 0 }],
			memories: [],
		})

		answering = true
		const next = await start(env)
		expect((await upload.complete()).status).toBe(201)
		expect(await stop(next)).toMatchObject({ code: 0, killed: false })
		expect(inspect(env)).toEqual({
			integrity: 'ok',
			uploads: [{ received: bytes.length, completed: 1 }],
			memories: [{ id }],
		})
		expect([...stored]).toEqual([[`/private-fixture/owner/${id}.glb`, bytes.length]])
	} finally {
		storage.stop(true)
	}
})
