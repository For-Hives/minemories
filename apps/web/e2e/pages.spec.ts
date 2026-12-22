import { localeOptions } from '../src/i18n/locales'
import japanese from '../src/i18n/locales/ja.json' with { type: 'json' }
import { metadataFor, publicMetadata } from '../src/route-metadata'
import { expect, openPage, shown, test } from './page-check'

const signedOut = ['/login', '/login/forgot', '/login/reset', '/register']

// The list the build itself reads: a new page is checked without touching this file.
for (const { path, title } of publicMetadata) {
	test(`the public page ${path} opens`, async ({ page }) => {
		expect(await openPage(page, path)).toEqual(shown(title))
	})
}
for (const path of signedOut) {
	test(`the signed-out page ${path} opens`, async ({ page }) => {
		expect(await openPage(page, path)).toEqual(shown(metadataFor(path).title))
	})
}
test('the home page opens in French', async ({ page }) => {
	expect(await openPage(page, '/fr')).toEqual(shown(metadataFor('/', 'fr').title))
})
test('the home page opens in Japanese, whose catalogue is loaded on demand', async ({ page }) => {
	expect(await openPage(page, '/ja')).toEqual(shown(japanese['Minemories: your Minecraft builds in 3D']))
})
test('an unknown address shows the 404 page', async ({ page, problems }) => {
	expect(await openPage(page, '/no-such-page')).toEqual(shown(metadataFor('/no-such-page').title, 404))
	// The browser reports the page's own status: the one error expected here.
	expect(problems.splice(0)).toEqual([expect.stringContaining('status of 404')])
})
for (const { id, prefix, tag } of localeOptions.filter(option => option.prefix)) {
	// @http: no browser, so the mobile project leaves it out.
	test(`every public page exists in ${id}`, { tag: '@http' }, async ({ request }) => {
		for (const { path } of publicMetadata) {
			const url = path === '/' ? `/${prefix}` : `/${prefix}${path}`
			// biome-ignore lint/performance/noAwaitInLoops: one page at a time, so a failure names it.
			const response = await request.get(url)
			expect(response.status(), url).toBe(200)
			const html = await response.text()
			expect(html, url).toContain(`<html lang="${tag}"`)
			expect(html, url).toMatch(/<h1[\s>]/)
		}
	})
}
