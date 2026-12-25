/** What `scripts/e2e-web.mjs` started, for the seed and the browser checks. */
function required(name: string): string {
	const value = process.env[name]
	if (!value) throw new Error(`${name} is missing: run these checks with \`bun run web:e2e\`.`)
	return value
}
export const webOrigin = required('E2E_WEB_ORIGIN')
export const apiOrigin = required('E2E_API_ORIGIN')
export const password = required('E2E_PASSWORD')
export const emails = { player: required('E2E_PLAYER_EMAIL'), admin: required('E2E_ADMIN_EMAIL') }
export const captureName = 'E2E tower'
