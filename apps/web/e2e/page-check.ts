import { test as base, expect, type Page } from '@playwright/test'
import { modIndexFixture } from '../src/testing/mod-index'
import { PNG } from '../src/testing/quads-glb'
import { apiOrigin, webOrigin } from './environment'

const roadmap = {
	updatedAt: '2026-11-07T11:00:00Z',
	columns: {
		inProgress: {
			items: [
				{
					number: 12,
					title: 'AFK capture timeline',
					url: 'https://github.com/For-Hives/minemories/issues/12',
					areas: ['mod', 'api'],
					updatedAt: '2026-11-05T12:00:00Z',
					closedAt: null,
				},
			],
			more: 0,
		},
		planned: { items: [], more: 0 },
		done: { items: [], more: 0 },
	},
}
const index = modIndexFixture({ 'neoforge-mc1.21.1': ['0.36.0-beta.1'], 'fabric-mc1.21.1': ['0.36.0-beta.1'] })
/** What the API reads on GitHub and in the JAR bucket: fixed here, so no check depends on another service. */
const fixedAnswers: Record<string, unknown> = {
	[`${apiOrigin}/api/roadmap`]: roadmap,
	[`${apiOrigin}/downloads/index.json`]: index,
}
const cors = { 'access-control-allow-origin': webOrigin, 'access-control-allow-credentials': 'true' }
/** The only other hosts the site may talk to; a request anywhere else is aborted, and its console error fails the check. */
const outside: Record<string, { contentType: string; body: string | Buffer }> = {
	'challenges.cloudflare.com': {
		contentType: 'text/javascript',
		body: "window.turnstile={render:()=>'widget',reset(){},remove(){}}",
	},
	'head.sttr.io': { contentType: 'image/png', body: Buffer.from(PNG, 'base64') },
}

export const test = base.extend<{ problems: string[] }>({
	// `auto`: every check listens for errors, including the ones that say nothing about them.
	problems: [
		async ({ context }, use) => {
			const problems: string[] = []
			context.on('weberror', error => problems.push(`uncaught: ${error.error().message}`))
			context.on('console', message => {
				if (message.type() === 'error') problems.push(`console: ${message.text()} (${message.location().url})`)
			})
			await context.route(
				url => url.origin !== webOrigin,
				route => {
					const url = new URL(route.request().url())
					const json = fixedAnswers[url.origin + url.pathname]
					if (json) return route.fulfill({ json, headers: cors })
					if (url.origin === apiOrigin) return route.continue()
					const answer = outside[url.hostname]
					return answer ? route.fulfill({ ...answer, headers: cors }) : route.abort()
				}
			)
			await use(problems)
			expect(problems).toEqual([])
		},
		{ auto: true },
	],
})
export { expect }

/** Scrolls to the end so everything drawn on sight is drawn, then lists the pictures that did not load. */
async function brokenPictures(page: Page): Promise<string[]> {
	await page.evaluate(async () => {
		for (let top = 0; top < document.documentElement.scrollHeight; top += window.innerHeight) {
			window.scrollTo({ top, behavior: 'instant' })
			// biome-ignore lint/performance/noAwaitInLoops: each screen must be drawn before the next one is reached.
			await new Promise(requestAnimationFrame)
		}
		for (const image of document.images) image.loading = 'eager'
	})
	await page.waitForFunction(() => [...document.images].every(image => image.complete))
	return page.evaluate(() =>
		[...document.images].filter(image => image.naturalWidth === 0).map(image => image.currentSrc || image.outerHTML)
	)
}

/** Opens an address and reports what a visitor gets, once the app itself says the page is on screen. */
export async function openPage(page: Page, path: string) {
	const response = await page.goto(path)
	// Set by lib/boot-progress.ts. Without it, the static HTML alone would pass, whatever the scripts do next.
	await page.locator('html[data-mm-ready="1"]').waitFor()
	return {
		status: response?.status(),
		title: await page.title(),
		heading: await page.locator('h1').first().isVisible(),
		brokenPictures: await brokenPictures(page),
	}
}
export const shown = (title: string, status = 200) => ({ status, title, heading: true, brokenPictures: [] })
