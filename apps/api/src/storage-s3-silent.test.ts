import { afterAll, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'

/**
 * An S3 endpoint that accepts the connection and never answers (a proxy in front of a lost container). A closed port would
 * not do: it is refused at once.
 */
const directory = mkdtempSync(join(tmpdir(), 'minemories-silent-s3-'))
const connections = new Set<Socket>()
/** What the endpoint does with a request; nothing by default. */
let answer: (socket: Socket) => void = () => undefined
const s3 = createServer(socket => {
	connections.add(socket)
	socket.on('error', () => undefined)
	socket.once('data', () => answer(socket))
})
await new Promise<void>(resolve => {
	s3.listen(0, '127.0.0.1', resolve)
})
process.env.S3_ENDPOINT = `http://127.0.0.1:${(s3.address() as { port: number }).port}`
process.env.STORAGE_DRIVER = 's3'
process.env.DATABASE_PATH = join(directory, 'test.sqlite')
process.env.UPLOADS_PATH = join(directory, 'uploads')
process.env.WEB_ORIGIN = 'https://minemories.test'
process.env.TRUSTED_PROXY_IPS = ''
process.env.BETTER_AUTH_SECRET = 'test-auth-secret-at-least-32-characters'
process.env.PAIRING_PEPPER = 'test-pairing-pepper-at-least-32-characters'

const { fetchApi } = await import('./index')
const { database } = await import('./database')
const { readMemoryStream } = await import('./storage')
const { getS3Object } = await import('./storage-s3')
// The production server, with its default 10 s idle limit.
const api = Bun.serve({ port: 0, fetch: fetchApi })

afterAll(async () => {
	for (const socket of connections) socket.destroy()
	s3.close()
	await api.stop(true)
	database.close()
	rmSync(directory, { recursive: true, force: true })
})

test('a storage that never answers gives the site a readable 503 before the server drops the request', async () => {
	const silenced = spyOn(console, 'error').mockImplementation(() => undefined)
	const started = performance.now()
	const [response] = await Promise.all([
		fetch(new URL('/downloads/index.json', api.url), { headers: { origin: 'https://minemories.test' } }),
		expect(readMemoryStream('owner/capture.glb')).rejects.toThrow(),
	])
	expect(performance.now() - started).toBeLessThan(9000)
	expect(response.status).toBe(503)
	expect(await response.json()).toEqual({ error: 'downloads_unavailable' })
	// Without it the browser hides the answer and the page only sees a network error.
	expect(response.headers.get('access-control-allow-origin')).toBe('https://minemories.test')
	silenced.mockRestore()
}, 20_000)

test('only the answer is timed: a body slower than the limit arrives whole', async () => {
	answer = socket => {
		socket.write('HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nabc')
		setTimeout(() => socket.end('def'), 2500)
	}
	const { Body } = await getS3Object('minemories', 'owner/large.glb', undefined, 1500)
	const chunks: Buffer[] = []
	for await (const chunk of Body as Readable) chunks.push(Buffer.from(chunk))
	expect(Buffer.concat(chunks).toString()).toBe('abcdef')
}, 20_000)
