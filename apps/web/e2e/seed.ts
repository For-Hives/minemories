/**
 * The data of the browser checks, made through the public API the way a player makes it: two accounts, a paired game and
 * one capture sent by the mod's endpoint. Run by `scripts/e2e-web.mjs`.
 */
import type { apiContract } from '@minemories/api-contract'
import { createORPCClient } from '@orpc/client'
import { RPCLink } from '@orpc/client/fetch'
import type { ContractRouterClient } from '@orpc/contract'
import { compressedSample } from '../src/testing/quads-glb'
import { apiOrigin, captureName, emails, password, webOrigin } from './environment'

async function post(path: string, headers: Record<string, string>, body: BodyInit) {
	const response = await fetch(`${apiOrigin}${path}`, { method: 'POST', headers, body })
	if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`)
	return response
}
const json = { 'content-type': 'application/json', origin: webOrigin }

async function signUp(email: string, name: string) {
	const response = await post('/api/auth/sign-up/email', json, JSON.stringify({ email, password, name }))
	return response.headers
		.getSetCookie()
		.map(cookie => cookie.split(';')[0])
		.join('; ')
}

const cookie = await signUp(emails.player, 'E2E player')
await signUp(emails.admin, 'E2E admin')

const client: ContractRouterClient<typeof apiContract> = createORPCClient(
	new RPCLink({ url: `${apiOrigin}/rpc`, headers: { cookie, origin: webOrigin } })
)
const { code } = await client.pairing.create()
const paired = await post('/api/mod/pair', json, JSON.stringify({ code, name: 'E2E game' }))
const { deviceToken } = (await paired.json()) as { deviceToken: string }
const { plain } = await compressedSample()
await post(
	'/api/mod/memories',
	{ authorization: `Bearer ${deviceToken}`, 'content-type': 'model/gltf-binary', 'x-memory-name': captureName },
	new Blob([new Uint8Array(plain)])
)
