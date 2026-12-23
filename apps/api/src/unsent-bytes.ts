import { existsSync, readFileSync } from 'node:fs'

const blanks = /\s+/

/**
 * Bytes of this port's connections that the kernel has not delivered yet. Bun counts a response as finished once the
 * kernel holds it, but a stopped container loses its network with them, and a slow download would miss its end.
 * The tables only exist on Linux; elsewhere there is no container to wait for.
 */
export function unsentBytes(port: number): number {
	const local = `:${port.toString(16).toUpperCase().padStart(4, '0')}`
	const tables = ['/proc/net/tcp', '/proc/net/tcp6'].filter(table => existsSync(table))
	let bytes = 0
	for (const line of tables.flatMap(table => readFileSync(table, 'latin1').split('\n'))) {
		// sl, local_address, rem_address, st, tx_queue:rx_queue
		const [, address, , , queues] = line.trim().split(blanks)
		if (address?.endsWith(local)) bytes += Number.parseInt(queues ?? '0', 16)
	}
	return bytes
}
