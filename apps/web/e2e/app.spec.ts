import { metadataFor } from '../src/route-metadata'
import { apiOrigin, captureName, emails, password, webOrigin } from './environment'
import { expect, openPage, shown, test } from './page-check'

test('a player signs in, finds the capture sent by the game, opens it in 3D and signs out', async ({
	page,
	isMobile,
}) => {
	await page.goto('/gallery')
	await expect(page).toHaveURL('/login')
	await page.getByLabel('Email or Minecraft name').fill(emails.player)
	await page.getByRole('textbox', { name: 'Password' }).fill(password)
	await page.getByRole('button', { name: 'Sign in' }).click()

	await expect(page).toHaveURL('/gallery')
	await page.getByRole('link', { name: `View ${captureName}` }).click()

	await expect(page).toHaveURL(/\/viewer\?memory=/)
	// The studio's buttons only come with a drawn scene, and "Cover" photographs it.
	await expect(page.getByRole('button', { name: 'Cover' })).toBeEnabled()
	await expect(page.getByLabel('Interactive 3D scene')).toBeVisible()
	await expect(page.getByRole('alert')).toHaveCount(0)

	expect(await openPage(page, '/account')).toEqual(shown(metadataFor('/account').title))
	await page.getByRole('button', { name: isMobile ? 'Menu' : /My account/ }).click()
	await page.getByRole('button', { name: 'Sign out' }).click()
	await expect(page).toHaveURL('/')
	await page.goto('/gallery')
	await expect(page).toHaveURL('/login')
})

test('an administrator opens every page of the console', async ({ page, context }) => {
	const signIn = await context.request.post(`${apiOrigin}/api/auth/sign-in/email`, {
		headers: { origin: webOrigin },
		data: { email: emails.admin, password },
	})
	expect(signIn.ok()).toBe(true)
	await page.goto('/admin')
	const links = page.getByRole('navigation', { name: 'Administration sections' }).getByRole('link')
	await expect(links).toHaveCount(7)
	const paths = await links.evaluateAll(items => items.map(item => item.getAttribute('href') ?? ''))
	for (const path of paths) {
		// biome-ignore lint/performance/noAwaitInLoops: one page at a time in one tab.
		expect(await openPage(page, path), path).toEqual(shown(metadataFor(path).title))
		await expect(page.getByText('Administrator access required'), path).toHaveCount(0)
	}
})
