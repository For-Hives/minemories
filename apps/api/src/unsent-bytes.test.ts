import { expect, test } from 'bun:test'
import { connect } from 'node:net'
import { unsentBytes } from './unsent-bytes'

test.skipIf(process.platform !== 'linux')('a response the client has not read yet counts as unsent', async () => {
	// More than a client that reads nothing can take in, less than the kernel accepts from the server.
	const body = Buffer.alloc(64 * 1024 * 1024)
	const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(body) })
	const port = server.port as number
	const client = connect(port, '127.0.0.1')
	try {
		expect(unsentBytes(port)).toBe(0)
		client.pause()
		client.write('GET / HTTP/1.1\r\nHost: test\r\nConnection: close\r\n\r\n')
		const deadline = Date.now() + 4000
		// biome-ignore lint/performance/noAwaitInLoops: polls until the kernel buffers are full.
		while (unsentBytes(port) === 0 && Date.now() < deadline) await Bun.sleep(10)
		expect(unsentBytes(port)).toBeGreaterThan(0)
		const closed = new Promise(resolve => client.once('close', resolve))
		client.resume()
		await closed
		expect(unsentBytes(port)).toBe(0)
	} finally {
		client.destroy()
		await server.stop(true)
	}
})
