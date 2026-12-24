// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { getStackName, setStackName } from '../lib/stack-names'
import { SERVER_NAME, useServerProfiles } from './useServerProfiles'

type Profile = { key: string; name: string | null; cover: string | null }

const mocks = vi.hoisted(() => ({ serverProfiles: vi.fn(), renameServer: vi.fn() }))
vi.mock('../api-client', () => ({ apiClient: { memories: mocks } }))

function pending<T>() {
	let resolve!: (value: T) => void
	let reject!: (error: Error) => void
	const promise = new Promise<T>((yes, no) => {
		resolve = yes
		reject = no
	})
	return { promise, resolve, reject }
}
const newRead = () => pending<Profile[]>()
const newSave = (input: { key: string; name: string | null }) => ({ ...pending<{ ok: true }>(), input })

/** Every API call waits until the test answers it, so each test picks the order of the answers. */
let reads: ReturnType<typeof newRead>[] = []
let saves: ReturnType<typeof newSave>[] = []

beforeEach(() => {
	localStorage.clear()
	reads = []
	saves = []
	mocks.serverProfiles.mockImplementation(() => {
		const read = newRead()
		reads.push(read)
		return read.promise
	})
	mocks.renameServer.mockImplementation(input => {
		const save = newSave(input)
		saves.push(save)
		return save.promise
	})
})
afterEach(() => {
	cleanup()
	vi.resetAllMocks()
})

async function gallery() {
	const view = renderHook(({ revision }) => useServerProfiles(['home', 'other'], revision), {
		initialProps: { revision: 1 },
	})
	await act(async () => {})
	return {
		name: (key: string) => view.result.current.profiles.get(key)?.name ?? null,
		/** Sends the rename without waiting for the account; a refusal is the page's to report. */
		rename: (key: string, name: string) =>
			act(async () => {
				view.result.current.rename(key, name).catch(() => {})
			}),
		refresh: (revision: number) => act(async () => view.rerender({ revision })),
	}
}
const answer = (index: number, ...list: Profile[]) => act(async () => reads[index]?.resolve(list))
const accept = (index: number) => act(async () => saves[index]?.resolve({ ok: true }))
const refuse = (index: number) => act(async () => saves[index]?.reject(new Error('offline')))
const profile = (key: string, name: string | null): Profile => ({ key, name, cover: null })

test('a read overtaken by a newer one never shows its names, even while it was saving a local name', async () => {
	setStackName('home', SERVER_NAME, 'Local')
	const page = await gallery()
	await answer(0, profile('other', 'Before'))
	await page.refresh(2)
	await answer(1, profile('home', 'Local'), profile('other', 'After'))
	await accept(0)
	expect(page.name('other')).toBe('After')
	expect(page.name('home')).toBe('Local')
})

test('the names of the account show without waiting for a local name to be saved, or when it is refused', async () => {
	setStackName('home', SERVER_NAME, 'Local')
	const page = await gallery()
	await answer(0, profile('other', 'Account'))
	expect(page.name('other')).toBe('Account')
	expect(page.name('home')).toBe('Local')
	await refuse(0)
	expect(page.name('other')).toBe('Account')
	// Refused: the browser keeps the name, and the next read sends it again.
	expect(getStackName('home', SERVER_NAME)).toBe('Local')
	await page.refresh(2)
	await answer(1, profile('other', 'Account'))
	await accept(1)
	expect(page.name('home')).toBe('Local')
	expect(getStackName('home', SERVER_NAME)).toBeNull()
})

test('a local name saved by an overtaken read stays on screen when the newer read left before it', async () => {
	setStackName('home', SERVER_NAME, 'Local')
	const page = await gallery()
	await answer(0)
	await page.refresh(2)
	await accept(0)
	await answer(1)
	expect(getStackName('home', SERVER_NAME)).toBeNull()
	expect(page.name('home')).toBe('Local')
})

test('a read sent before a rename was saved does not bring the previous name back', async () => {
	const page = await gallery()
	await answer(0, profile('home', 'Old'), profile('other', 'Before'))
	await page.refresh(2)
	await page.rename('home', 'New')
	await accept(0)
	await answer(1, profile('home', 'Old'), profile('other', 'After'))
	expect(page.name('home')).toBe('New')
	expect(page.name('other')).toBe('After')
	// The next read is sent after the rename: the account decides again.
	await page.refresh(3)
	await answer(2, profile('home', 'From another device'))
	expect(page.name('home')).toBe('From another device')
})

test('a local name never replaces the one typed while the profiles were being read', async () => {
	setStackName('home', SERVER_NAME, 'Local')
	const page = await gallery()
	await page.rename('home', 'Typed')
	await accept(0)
	await answer(0)
	expect(saves.map(save => save.input.name)).toEqual(['Typed'])
	expect(page.name('home')).toBe('Typed')
})

test('a local name the account refuses does not take back the one typed meanwhile', async () => {
	setStackName('home', SERVER_NAME, 'Local')
	const page = await gallery()
	await answer(0)
	await page.rename('home', 'Typed')
	await refuse(0)
	expect(page.name('home')).toBe('Typed')
	await accept(1)
	expect(page.name('home')).toBe('Typed')
	expect(getStackName('home', SERVER_NAME)).toBeNull()
})

test('a rename refused before the first read answers leaves the name of the account', async () => {
	const page = await gallery()
	await page.rename('home', 'Typed')
	await refuse(0)
	expect(page.name('home')).toBeNull()
	await answer(0, profile('home', 'Account'))
	expect(page.name('home')).toBe('Account')
})

test('a rename refused during a later read shows the name given on another device, whichever answers first', async () => {
	const page = await gallery()
	await answer(0, profile('home', 'Old'))
	await page.refresh(2)
	await page.rename('home', 'Typed')
	await refuse(0)
	expect(page.name('home')).toBe('Old')
	await answer(1, profile('home', 'From another device'))
	expect(page.name('home')).toBe('From another device')

	await page.refresh(3)
	await page.rename('home', 'Typed again')
	await answer(2, profile('home', 'Changed once more'))
	expect(page.name('home')).toBe('Typed again')
	await refuse(1)
	expect(page.name('home')).toBe('Changed once more')
})

test('a refused rename does not let an older read take back the one accepted before it', async () => {
	const page = await gallery()
	await answer(0, profile('home', 'Old'))
	await page.refresh(2)
	await page.rename('home', 'Accepted')
	await accept(0)
	await page.rename('home', 'Refused')
	await refuse(1)
	expect(page.name('home')).toBe('Accepted')
	await answer(1, profile('home', 'Old'))
	expect(page.name('home')).toBe('Accepted')
})

test('an older rename still being saved does not come back over a newer one', async () => {
	const page = await gallery()
	await answer(0, profile('home', 'Old'))
	await page.rename('home', 'First')
	await page.rename('home', 'Second')
	await accept(1)
	await page.refresh(2)
	await answer(1, profile('home', 'Second'))
	expect(page.name('home')).toBe('Second')
	await accept(0)
	expect(page.name('home')).toBe('Second')
})
