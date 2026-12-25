// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { act } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { SharePanel } from '../components/SharePanel'
import { type DialogTarget, GalleryDialog } from './GalleryDialog'
import { GalleryPage } from './GalleryPage'
import { ServerSheet } from './ServerSheet'

const mocks = vi.hoisted(() => ({
	serverProfiles: vi.fn(async () => [] as { key: string; name: string | null; cover: string | null }[]),
	renameServer: vi.fn(async () => ({ ok: true as const })),
	list: vi.fn(),
	trashList: vi.fn(),
	trash: vi.fn(),
	restore: vi.fn(),
	remove: vi.fn(),
	emptyTrash: vi.fn(),
	storage: vi.fn(),
	rename: vi.fn(),
	shareStatus: vi.fn(),
	createShare: vi.fn(),
	revokeShare: vi.fn(),
	notify: vi.fn(),
	navigate: vi.fn(),
	setFile: vi.fn(),
	download: vi.fn(),
}))
vi.mock('../lib/capture-file', async importOriginal => ({
	...(await importOriginal<typeof import('../lib/capture-file')>()),
	downloadCapture: mocks.download,
}))
vi.mock('../app-context', () => ({
	useAppContext: () => ({ session: { user: { name: 'Tester' } }, notify: mocks.notify, setViewerFile: mocks.setFile }),
}))
vi.mock('../api-client', () => ({
	apiBase: 'http://localhost:3001',
	apiClient: {
		account: {
			storage: () => mocks.storage(),
		},
		pairing: { status: async () => ({ paired: false }) },
		memories: {
			list: mocks.list,
			listTrash: mocks.trashList,
			trash: mocks.trash,
			restore: mocks.restore,
			delete: mocks.remove,
			emptyTrash: mocks.emptyTrash,
			rename: mocks.rename,
			shareStatus: mocks.shareStatus,
			createShare: mocks.createShare,
			revokeShare: mocks.revokeShare,
			serverProfiles: mocks.serverProfiles,
			renameServer: mocks.renameServer,
		},
	},
}))
vi.mock('react-router', async original => ({
	...(await original<typeof import('react-router')>()),
	useNavigate: () => mocks.navigate,
}))
function capture(id = 'one', name = 'Cabin') {
	return {
		id,
		name,
		size: 100,
		createdAt: '2026-10-01T12:00:00Z',
		metadata: {
			worldName: 'World',
			serverName: null,
			seed: '1',
			x: 1,
			y: 2,
			z: 3,
			dayTime: null,
			biome: null,
			dimension: null,
			thumbnail: null,
			icon: null as string | null,
			capturedAt: null,
			raining: false,
			thundering: false,
		},
	}
}
let memories = [capture()]
let trash: Array<ReturnType<typeof capture> & { deletedAt: string; purgeAt: string }> = []
beforeEach(() => {
	vi.resetAllMocks()
	localStorage.clear()
	memories = [capture()]
	trash = []
	mocks.list.mockImplementation(async () => structuredClone(memories))
	mocks.trashList.mockImplementation(async () => structuredClone(trash))
	mocks.trash.mockImplementation(async ({ id }) => {
		const item = memories.find(m => m.id === id)
		if (item)
			trash.push({
				...item,
				deletedAt: new Date().toISOString(),
				purgeAt: new Date(Date.now() + 86400000).toISOString(),
			})
		memories = memories.filter(m => m.id !== id)
	})
	mocks.restore.mockImplementation(async ({ id }) => {
		const item = trash.find(m => m.id === id)
		if (item) memories.push(item)
		trash = trash.filter(m => m.id !== id)
	})
	mocks.remove.mockImplementation(async ({ id }) => {
		trash = trash.filter(m => m.id !== id)
	})
	mocks.emptyTrash.mockImplementation(async () => {
		const deleted = trash.length
		trash = []
		return { deleted }
	})
	mocks.storage.mockResolvedValue({
		availableBytes: 1000,
		limitBytes: 1000,
		usedBytes: 0,
		pendingDeletionBytes: 0,
		reservedBytes: 0,
		trashBytes: 0,
	})
	mocks.rename.mockImplementation(async ({ id, name }) => {
		memories = memories.map(m => (m.id === id ? { ...m, name } : m))
	})
	mocks.shareStatus.mockResolvedValue({ shared: false })
	mocks.createShare.mockResolvedValue({ urlPath: '/share/fixture-token' })
	mocks.revokeShare.mockResolvedValue({ ok: true })
	mocks.serverProfiles.mockResolvedValue([])
	mocks.renameServer.mockResolvedValue({ ok: true })
})
afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
	vi.useRealTimers()
	vi.unstubAllGlobals()
})
function page() {
	return render(
		<MemoryRouter>
			<GalleryPage />
		</MemoryRouter>
	)
}
async function expand() {
	await screen.findByRole('heading', { name: 'Cabin' }, { timeout: 10000 })
}
function card(name = 'Cabin') {
	return screen.getByRole('heading', { name, level: 3 }).closest('article') as HTMLElement
}
function deferred<T>() {
	let resolve!: (value: T) => void, reject!: (error: Error) => void
	const promise = new Promise<T>((yes, no) => {
		resolve = yes
		reject = no
	})
	return { promise, resolve, reject }
}
test('capture moves to trash, restores, and is only permanently deleted after confirmation', async () => {
	const confirm = vi.spyOn(window, 'confirm')
	page()
	await expand()
	fireEvent.click(screen.getByRole('button', { name: 'Move Cabin to trash' }))
	const bin = await screen.findByRole('region', { name: 'Trash' })
	expect(mocks.trash).toHaveBeenCalledWith({ id: 'one' })
	fireEvent.click(within(bin).getByRole('button', { name: '↩ Restore' }))
	await waitFor(() => expect(screen.queryByRole('region', { name: 'Trash' })).toBeNull())
	expect(screen.getByRole('heading', { name: 'Cabin' })).toBeTruthy()
	fireEvent.click(screen.getByRole('button', { name: 'Move Cabin to trash' }))
	const trashed = await screen.findByRole('region', { name: 'Trash' })
	const opener = within(trashed).getByRole('button', { name: 'Delete forever' })
	// The gallery's own panel asks, never the browser's confirm box; Cancel, Escape and the veil leave the capture.
	opener.focus()
	fireEvent.click(opener)
	const ask = screen.getByRole('alertdialog', { name: 'Delete Cabin forever?' })
	expect(ask.getAttribute('aria-describedby')).toBe('gallery-confirm-note')
	expect(within(ask).getByText('This cannot be undone.')).toBeTruthy()
	expect(document.activeElement).toBe(ask)
	fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }))
	expect(screen.queryByRole('alertdialog')).toBeNull()
	expect(document.activeElement).toBe(opener)
	fireEvent.click(opener)
	fireEvent.keyDown(document, { key: 'Escape' })
	expect(screen.queryByRole('alertdialog')).toBeNull()
	fireEvent.click(opener)
	fireEvent.click(document.querySelector('.gallery-backdrop-hit') as HTMLElement)
	expect(screen.queryByRole('alertdialog')).toBeNull()
	expect(mocks.remove).not.toHaveBeenCalled()
	fireEvent.click(opener)
	fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete forever' }))
	expect(screen.queryByRole('alertdialog')).toBeNull()
	await waitFor(() => expect(screen.queryByRole('region', { name: 'Trash' })).toBeNull())
	expect(mocks.remove).toHaveBeenCalledExactlyOnceWith({ id: 'one' })
	expect(mocks.notify).toHaveBeenCalledWith('Memory deleted forever.')
	expect(confirm).not.toHaveBeenCalled()
})
test('delete forever answers at once, holds the card buttons and drops the card before the lists reload', async () => {
	trash = [
		{ ...capture(), deletedAt: new Date().toISOString(), purgeAt: new Date(Date.now() + 86400000).toISOString() },
		{
			...capture('two', 'Tower'),
			deletedAt: new Date().toISOString(),
			purgeAt: new Date(Date.now() + 86400000).toISOString(),
		},
	]
	memories = []
	page()
	const bin = await screen.findByRole('region', { name: 'Trash' })
	const erasing = deferred<void>()
	mocks.remove.mockImplementationOnce(async ({ id }) => {
		await erasing.promise
		trash = trash.filter(m => m.id !== id)
	})
	const cabin = () => within(bin).getByRole('heading', { name: 'Cabin' }).closest('article') as HTMLElement
	fireEvent.click(within(cabin()).getByRole('button', { name: 'Delete forever' }))
	fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete forever' }))
	// The opener is now disabled, so focus lands on the trash heading rather than on the page body.
	expect(document.activeElement).toBe(within(bin).getByRole('heading', { level: 2 }))
	// While the server erases the file, the card says so and both of its actions wait.
	const busy = within(cabin()).getByRole('button', { name: 'Deleting…' }) as HTMLButtonElement
	expect(busy.disabled).toBe(true)
	expect((within(cabin()).getByRole('button', { name: '↩ Restore' }) as HTMLButtonElement).disabled).toBe(true)
	expect(cabin().getAttribute('aria-busy')).toBe('true')
	expect(cabin().classList.contains('is-deleting')).toBe(true)
	expect(mocks.remove).toHaveBeenCalledTimes(1)
	// The other card stays usable.
	const tower = within(bin).getByRole('heading', { name: 'Tower' }).closest('article') as HTMLElement
	expect((within(tower).getByRole('button', { name: 'Delete forever' }) as HTMLButtonElement).disabled).toBe(false)
	// A reload that starts while the server erases (the Refresh button here) and answers late with the old list must
	// neither hold the card back nor bring it back.
	const stale = deferred<typeof trash>()
	const before = structuredClone(trash)
	mocks.trashList.mockImplementationOnce(() => stale.promise)
	fireEvent.click(screen.getByRole('button', { name: /Refresh/ }))
	// The reload after the deletion is slow too: the card leaves before it answers.
	const after = deferred<typeof trash>()
	mocks.trashList.mockImplementationOnce(() => after.promise)
	await act(async () => {
		erasing.resolve()
		await erasing.promise
	})
	await waitFor(() => expect(within(bin).queryByRole('heading', { name: 'Cabin' })).toBeNull())
	expect(within(bin).getByRole('heading', { name: 'Tower' })).toBeTruthy()
	expect(mocks.notify).toHaveBeenCalledWith('Memory deleted forever.')
	await act(async () => {
		stale.resolve(before)
		await stale.promise
	})
	expect(within(bin).queryByRole('heading', { name: 'Cabin' })).toBeNull()
	expect(within(bin).getByRole('heading', { name: 'Tower' })).toBeTruthy()
	await act(async () => {
		after.resolve(structuredClone(trash))
		await after.promise
	})
	expect(within(bin).queryByRole('heading', { name: 'Cabin' })).toBeNull()
	expect(mocks.trashList).toHaveBeenCalledTimes(3)
})
test('empty trash asks once, deletes every trashed capture in one request and moves the focus to the page title', async () => {
	const trashed = (id: string, name: string) => ({
		...capture(id, name),
		deletedAt: new Date().toISOString(),
		purgeAt: new Date(Date.now() + 86400000).toISOString(),
	})
	trash = [trashed('one', 'Cabin'), trashed('two', 'Tower'), trashed('three', 'Mill')]
	memories = []
	page()
	const bin = await screen.findByRole('region', { name: 'Trash' })
	const empty = within(bin).getByRole('button', { name: 'Empty trash' })
	// Cancel asks nothing of the server and gives the focus back.
	empty.focus()
	fireEvent.click(empty)
	const ask = screen.getByRole('alertdialog', { name: 'Empty the trash?' })
	expect(ask.textContent).toContain('Deletes 3 memories forever. You can’t undo this.')
	fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }))
	expect(screen.queryByRole('alertdialog')).toBeNull()
	expect(document.activeElement).toBe(empty)
	expect(mocks.emptyTrash).not.toHaveBeenCalled()
	// Confirmed: one request, every card waits while it runs, and the trash leaves at once when it answers.
	const erasing = deferred<void>()
	mocks.emptyTrash.mockImplementationOnce(async () => {
		await erasing.promise
		const deleted = trash.length
		trash = []
		return { deleted }
	})
	fireEvent.click(empty)
	fireEvent.click(
		within(screen.getByRole('alertdialog', { name: 'Empty the trash?' })).getByRole('button', { name: 'Empty trash' })
	)
	expect(mocks.emptyTrash).toHaveBeenCalledTimes(1)
	expect((within(bin).getByRole('button', { name: 'Emptying…' }) as HTMLButtonElement).disabled).toBe(true)
	for (const name of ['Cabin', 'Tower', 'Mill']) {
		const item = within(bin).getByRole('heading', { name }).closest('article') as HTMLElement
		expect((within(item).getByRole('button', { name: 'Deleting…' }) as HTMLButtonElement).disabled).toBe(true)
	}
	// A reload that answers late with the old trash cannot bring it back.
	const stale = deferred<typeof trash>()
	const before = structuredClone(trash)
	mocks.trashList.mockImplementationOnce(() => stale.promise)
	fireEvent.click(screen.getByRole('button', { name: /Refresh/ }))
	// The reload after emptying is slow too: the trash leaves before it answers.
	const after = deferred<typeof trash>()
	mocks.trashList.mockImplementationOnce(() => after.promise)
	await act(async () => {
		erasing.resolve()
		await erasing.promise
	})
	await waitFor(() => expect(screen.queryByRole('region', { name: 'Trash' })).toBeNull())
	expect(mocks.notify).toHaveBeenCalledWith('Trash emptied.')
	expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Your gallery', level: 1 }))
	await act(async () => {
		stale.resolve(before)
		await stale.promise
	})
	expect(screen.queryByRole('region', { name: 'Trash' })).toBeNull()
	await act(async () => {
		after.resolve([])
		await after.promise
	})
	expect(screen.queryByRole('region', { name: 'Trash' })).toBeNull()
	expect(mocks.remove).not.toHaveBeenCalled()
})

test('a refused empty trash keeps every capture in it and says so', async () => {
	trash = [
		{ ...capture(), deletedAt: new Date().toISOString(), purgeAt: new Date(Date.now() + 86400000).toISOString() },
	]
	memories = []
	mocks.emptyTrash.mockRejectedValueOnce(new Error('offline'))
	page()
	const bin = await screen.findByRole('region', { name: 'Trash' })
	fireEvent.click(within(bin).getByRole('button', { name: 'Empty trash' }))
	fireEvent.click(
		within(screen.getByRole('alertdialog', { name: 'Empty the trash?' })).getByRole('button', { name: 'Empty trash' })
	)
	expect((await screen.findByRole('alert')).textContent).toBe('Could not empty the trash.')
	expect(within(bin).getByRole('heading', { name: 'Cabin' })).toBeTruthy()
	expect((within(bin).getByRole('button', { name: 'Empty trash' }) as HTMLButtonElement).disabled).toBe(false)
	expect(mocks.notify).not.toHaveBeenCalledWith('Trash emptied.')
})

test('the storage card says what the figure holds besides the captures on show', async () => {
	mocks.storage.mockResolvedValue({
		availableBytes: 0,
		limitBytes: 3072,
		usedBytes: 3072,
		pendingDeletionBytes: 1024,
		reservedBytes: 512,
		trashBytes: 1536,
	})
	memories = []
	trash = []
	page()
	const card = await screen.findByRole('region', { name: 'Space used' })
	await waitFor(() =>
		expect(
			within(card)
				.getAllByRole('listitem')
				.map(item => item.textContent)
		).toEqual(['Includes 1.5 KiB in the trash.', '512 B still uploading.', '1 KiB being deleted.'])
	)
	cleanup()
	mocks.storage.mockResolvedValue({
		availableBytes: 1000,
		limitBytes: 1000,
		usedBytes: 0,
		pendingDeletionBytes: 0,
		reservedBytes: 0,
		trashBytes: 0,
	})
	page()
	const clean = await screen.findByRole('region', { name: 'Space used' })
	expect(within(clean).queryByRole('list')).toBeNull()
})

test('the confirmation closes by itself when its snapshot leaves the trash elsewhere, without deleting anything', async () => {
	const stamp = { deletedAt: new Date().toISOString(), purgeAt: new Date(Date.now() + 86400000).toISOString() }
	trash = [
		{ ...capture(), ...stamp },
		{ ...capture('two', 'Tower'), ...stamp },
	]
	memories = []
	page()
	const bin = await screen.findByRole('region', { name: 'Trash' })
	const cabin = within(bin).getByRole('heading', { name: 'Cabin' }).closest('article') as HTMLElement
	fireEvent.click(within(cabin).getByRole('button', { name: 'Delete forever' }))
	expect(screen.getByRole('alertdialog', { name: 'Delete Cabin forever?' })).toBeTruthy()
	// Restored from another device: the next refresh no longer lists it in the trash.
	trash = trash.filter(item => item.id !== 'one')
	memories = [capture()]
	fireEvent.click(screen.getByRole('button', { name: /Refresh/ }))
	await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
	expect(within(bin).queryByRole('heading', { name: 'Cabin' })).toBeNull()
	expect(mocks.remove).not.toHaveBeenCalled()
})
test.each(['trash', 'restore', 'remove'] as const)(
	'a failed %s action keeps the capture available and supports retry',
	async action => {
		if (action !== 'trash') {
			trash = [
				{ ...capture(), deletedAt: new Date().toISOString(), purgeAt: new Date(Date.now() + 86400000).toISOString() },
			]
			memories = []
		}
		mocks[action].mockRejectedValueOnce(new Error('fixture network unavailable'))
		page()
		if (action === 'trash') await expand()
		else await screen.findByRole('region', { name: 'Trash' })
		const button = () =>
			screen.getByRole('button', {
				name: { trash: 'Move Cabin to trash', restore: '↩ Restore', remove: 'Delete forever' }[action],
			})
		// Deleting for good goes through the gallery's confirmation panel each time.
		const press = () => {
			fireEvent.click(button())
			const ask = screen.queryByRole('alertdialog')
			if (ask) fireEvent.click(within(ask).getByRole('button', { name: 'Delete forever' }))
		}
		press()
		await screen.findByRole('alert')
		expect(screen.getByRole('heading', { name: 'Cabin' })).toBeTruthy()
		// A failed deletion gives the card its actions back for a retry.
		await waitFor(() => expect((button() as HTMLButtonElement).disabled).toBe(false))
		press()
		await waitFor(() => expect(mocks[action]).toHaveBeenCalledTimes(2))
	}
)
test('snapshot renaming keeps a cancelled draft, discards it on request, trims, retries and skips unchanged names', async () => {
	page()
	await expand()
	const pencil = screen.getByRole('button', { name: 'Rename Cabin' })
	fireEvent.click(pencil)
	const field = screen.getByLabelText('Memory name') as HTMLInputElement
	expect(document.activeElement).toBe(field)
	expect([field.selectionStart, field.selectionEnd]).toEqual([5, 5])
	expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true)
	// A trailing space is typed as is, but it is no change worth a draft.
	fireEvent.change(field, { target: { value: 'Cabin ' } })
	expect(field.value).toBe('Cabin ')
	expect(screen.queryByText('Draft, not saved yet')).toBeNull()
	expect(localStorage.getItem('minemories-form-drafts')).toBeNull()
	fireEvent.change(field, { target: { value: 'Discarded' } })
	expect(screen.getByText('Draft, not saved yet')).toBeTruthy()
	fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
	expect(mocks.rename).not.toHaveBeenCalled()
	expect(screen.getByRole('heading', { name: 'Cabin' })).toBeTruthy()
	expect(screen.getByText('Draft')).toBeTruthy()
	expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Rename Cabin' }))
	// A one-capture area renames the capture: the draft is the capture's, shared with its snapshot row.
	expect(Object.keys(JSON.parse(localStorage.getItem('minemories-form-drafts') ?? '{}'))).toEqual([
		JSON.stringify(['snapshot-name', 'local', 'one']),
	])

	fireEvent.click(screen.getByRole('button', { name: 'Rename Cabin' }))
	expect(screen.getByLabelText('Memory name')).toHaveProperty('value', 'Discarded')
	fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }))
	expect(screen.getByLabelText('Memory name')).toHaveProperty('value', 'Cabin')
	expect(document.activeElement).toBe(screen.getByLabelText('Memory name'))
	expect(screen.queryByText('Draft, not saved yet')).toBeNull()
	// Enter on an unchanged name only closes the field.
	fireEvent.submit(screen.getByLabelText('Memory name').closest('form') as HTMLFormElement)
	expect(screen.queryByLabelText('Memory name')).toBeNull()
	expect(mocks.rename).not.toHaveBeenCalled()

	fireEvent.click(screen.getByRole('button', { name: 'Rename Cabin' }))
	fireEvent.change(screen.getByLabelText('Memory name'), { target: { value: '  New cabin  ' } })
	mocks.rename.mockRejectedValueOnce(new Error('offline'))
	fireEvent.submit(screen.getByLabelText('Memory name').closest('form') as HTMLFormElement)
	expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Could not save this name.')
	expect(mocks.notify).toHaveBeenCalledWith('Could not save this name.')
	expect(screen.getByLabelText('Memory name')).toHaveProperty('value', '  New cabin  ')
	fireEvent.click(screen.getByRole('button', { name: 'Save' }))
	await screen.findByRole('heading', { name: 'New cabin' })
	expect(mocks.rename).toHaveBeenLastCalledWith({ id: 'one', name: 'New cabin' })
	expect(screen.getByText('Saved')).toBeTruthy()
	expect(screen.queryByText('Draft')).toBeNull()
	expect(localStorage.getItem('minemories-form-drafts')).toBeNull()
})
test('renaming from the right-click menu leaves focus in the field, caret at the end', async () => {
	page()
	await expand()
	fireEvent.contextMenu(card(), { clientX: 10, clientY: 10 })
	fireEvent.click(
		within(screen.getByRole('menu', { name: 'Cabin' })).getByRole('menuitem', { name: 'Rename this memory' })
	)
	const field = screen.getByLabelText('Memory name') as HTMLInputElement
	expect(screen.queryByRole('menu')).toBeNull()
	expect(document.activeElement).toBe(field)
	expect([field.selectionStart, field.selectionEnd]).toEqual([5, 5])
})
test('an unsaved area name survives leaving the gallery and is restored when editing starts again', async () => {
	memories.push(capture('two', 'Barn'))
	const view = page()
	await expand()
	fireEvent.click(screen.getByRole('button', { name: 'Rename this place' }))
	fireEvent.change(screen.getByLabelText('Place name'), { target: { value: 'Half typed' } })
	fireEvent.keyDown(screen.getByLabelText('Place name'), { key: 'Escape' })
	expect(screen.queryByLabelText('Place name')).toBeNull()
	expect(screen.getByText('Draft')).toBeTruthy()
	view.unmount()
	page()
	await expand()
	expect(screen.getByText('Draft')).toBeTruthy()
	fireEvent.click(screen.getByRole('button', { name: 'Rename this place' }))
	expect(screen.getByLabelText('Place name')).toHaveProperty('value', 'Half typed')
	expect(screen.getByText('Draft, not saved yet')).toBeTruthy()
	fireEvent.change(screen.getByLabelText('Place name'), { target: { value: 'Typed in full' } })
	fireEvent.keyDown(screen.getByLabelText('Place name'), { key: 'Enter' })
	fireEvent.click(screen.getByRole('button', { name: 'Save' }))
	expect(await screen.findByRole('heading', { name: 'Typed in full' })).toBeTruthy()
	expect(screen.queryByText('Draft')).toBeNull()
})
test('area names are local, support cancellation and survive reopening the gallery', async () => {
	memories.push(capture('two', 'Barn'))
	const view = page()
	await expand()
	fireEvent.click(screen.getByRole('button', { name: 'Rename this place' }))
	fireEvent.change(screen.getByLabelText('Place name'), { target: { value: 'My area' } })
	fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
	expect(screen.queryByText('My area')).toBeNull()
	fireEvent.click(screen.getByRole('button', { name: 'Rename this place' }))
	fireEvent.change(screen.getByLabelText('Place name'), { target: { value: '  My area  ' } })
	fireEvent.click(screen.getByRole('button', { name: 'Save' }))
	expect(await screen.findByText('My area')).toBeTruthy()
	expect(mocks.rename).not.toHaveBeenCalled()
	view.unmount()
	page()
	expect(await screen.findByText('My area')).toBeTruthy()
})
test('share panel creates, copies, replaces and revokes an explicit link', async () => {
	const copy = vi.fn().mockResolvedValue(undefined)
	Object.defineProperty(navigator, 'clipboard', { value: { writeText: copy }, configurable: true })
	page()
	await expand()
	fireEvent.click(within(card()).getByRole('button', { name: 'Share' }))
	fireEvent.click(await screen.findByRole('button', { name: 'Create a link' }))
	await screen.findByLabelText('Share link')
	expect(screen.getByLabelText('Share link')).toHaveProperty('value', `${window.location.origin}/share/fixture-token`)
	fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
	await waitFor(() => expect(copy).toHaveBeenCalledWith(`${window.location.origin}/share/fixture-token`))
	mocks.createShare.mockResolvedValueOnce({ urlPath: '/share/replaced-token' })
	fireEvent.click(screen.getByRole('button', { name: 'New link' }))
	await waitFor(() =>
		expect(screen.getByLabelText('Share link')).toHaveProperty(
			'value',
			`${window.location.origin}/share/replaced-token`
		)
	)
	fireEvent.click(screen.getByRole('button', { name: 'Stop sharing' }))
	await screen.findByRole('button', { name: 'Create a link' })
	expect(mocks.revokeShare).toHaveBeenCalledWith({ id: 'one', scope: 'memory' })
	expect(screen.queryByLabelText('Share link')).toBeNull()
})
test('sharing errors keep retry controls and do not expose raw errors', async () => {
	mocks.createShare.mockRejectedValueOnce(new Error('internal private secret'))
	page()
	await expand()
	fireEvent.click(within(card()).getByRole('button', { name: 'Share' }))
	fireEvent.click(await screen.findByRole('button', { name: 'Create a link' }))
	await waitFor(() => expect(mocks.notify).toHaveBeenCalledWith('Could not create this link.'))
	fireEvent.click(screen.getByRole('button', { name: 'Create a link' }))
	await screen.findByLabelText('Share link')
	mocks.revokeShare.mockRejectedValueOnce(new Error('offline'))
	fireEvent.click(screen.getByRole('button', { name: 'Stop sharing' }))
	await waitFor(() => expect(mocks.notify).toHaveBeenCalledWith('Could not stop sharing.'))
	expect(screen.getByLabelText('Share link')).toBeTruthy()
})
test('leaving a gallery prevents an obsolete share failure from notifying another page', async () => {
	const request = deferred<{ urlPath: string }>()
	mocks.createShare.mockReturnValueOnce(request.promise)
	const view = page()
	await expand()
	fireEvent.click(within(card()).getByRole('button', { name: 'Share' }))
	fireEvent.click(await screen.findByRole('button', { name: 'Create a link' }))
	view.unmount()
	await act(async () => request.reject(new Error('late failure')))
	expect(mocks.notify).not.toHaveBeenCalled()
})
test.each([false, true])('an older gallery response cannot overwrite a newer refresh (failure: %s)', async fails => {
	const request = deferred<ReturnType<typeof capture>[]>()
	mocks.list.mockReturnValueOnce(request.promise)
	page()
	fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
	await expand()
	await act(async () => {
		if (fails) request.reject(new Error('obsolete failure'))
		else request.resolve([])
	})
	expect(screen.getByRole('heading', { name: 'Cabin' })).toBeTruthy()
})

test('a completed trash request does not notify or refresh after the gallery was left', async () => {
	const request = deferred<void>()
	mocks.trash.mockReturnValueOnce(request.promise)
	const view = page()
	await expand()
	fireEvent.click(screen.getByRole('button', { name: 'Move Cabin to trash' }))
	const calls = mocks.list.mock.calls.length
	view.unmount()
	await act(async () => request.resolve())
	expect(mocks.notify).not.toHaveBeenCalled()
	expect(mocks.list).toHaveBeenCalledTimes(calls)
})
test('a rename rejected after leaving does not notify the next page', async () => {
	const request = deferred<void>()
	mocks.rename.mockReturnValueOnce(request.promise)
	const view = page()
	await expand()
	fireEvent.click(screen.getByRole('button', { name: 'Rename Cabin' }))
	fireEvent.change(screen.getByLabelText('Memory name'), { target: { value: 'New cabin' } })
	fireEvent.click(screen.getByRole('button', { name: 'Save' }))
	view.unmount()
	await act(async () => request.reject(new Error('late failure')))
	expect(mocks.notify).not.toHaveBeenCalled()
})
test('opening a gallery capture clears the previous local file and navigates by its ID', async () => {
	page()
	await expand()
	const view = screen.getByRole('link', { name: 'View Cabin' })
	expect(view.getAttribute('href')).toBe('/viewer?memory=one')
	fireEvent.click(view)
	expect(mocks.setFile).toHaveBeenCalledWith(null)
})
test('an area with several snapshots has one View action and a dialog to manage each snapshot', async () => {
	memories = [capture('two', 'Barn'), capture('one', 'Cabin')]
	page()
	await screen.findByRole('heading', { name: 'Barn' })
	expect(screen.queryByRole('heading', { name: 'Cabin' })).toBeNull()
	expect(screen.getAllByRole('link', { name: /^View/ })).toHaveLength(1)
	const opener = screen.getByRole('button', { name: 'Manage Barn' })
	opener.focus()
	fireEvent.click(opener)
	const dialog = await screen.findByRole('dialog', { name: 'Barn' })
	expect(within(dialog).getByRole('tab', { name: 'Memories', selected: true })).toBeTruthy()
	expect(within(dialog).getAllByRole('listitem')).toHaveLength(2)
	fireEvent.click(within(dialog).getByRole('tab', { name: 'Share' }))
	fireEvent.click(await within(dialog).findByRole('button', { name: 'Create a link' }))
	await waitFor(() => expect(mocks.createShare).toHaveBeenCalledWith({ id: 'two', scope: 'memory' }))
	fireEvent.click(within(dialog).getByRole('tab', { name: 'Memories' }))
	fireEvent.click(within(dialog).getByRole('button', { name: 'Share this memory: Cabin' }))
	await waitFor(() => expect(mocks.shareStatus).toHaveBeenCalledWith({ id: 'one', scope: 'memory' }))
	fireEvent.click(within(dialog).getByRole('tab', { name: 'Memories' }))
	fireEvent.click(within(dialog).getByRole('button', { name: 'Move Cabin to trash' }))
	await waitFor(() => expect(mocks.trash).toHaveBeenCalledWith({ id: 'one' }))
	fireEvent.keyDown(document, { key: 'Escape' })
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
	expect(document.activeElement).toBe(opener)
})
test('snapshots can be renamed from the manage dialog and the dialog traps keyboard focus', async () => {
	memories = [capture('two', 'Barn'), capture('one', 'Cabin')]
	page()
	fireEvent.click(await screen.findByRole('button', { name: 'Manage Barn' }))
	const dialog = await screen.findByRole('dialog', { name: 'Barn' })
	fireEvent.click(within(dialog).getByRole('button', { name: 'Rename Cabin' }))
	fireEvent.change(within(dialog).getByLabelText('Memory name'), { target: { value: '  Shed  ' } })
	fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
	await waitFor(() => expect(mocks.rename).toHaveBeenCalledWith({ id: 'one', name: 'Shed' }))
	await within(dialog).findByText('Shed')
	fireEvent.click(within(dialog).getByRole('button', { name: 'Rename Shed' }))
	fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
	const close = within(dialog).getByRole('button', { name: 'Close' })
	const controls = [...dialog.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), input')]
	close.focus()
	fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
	expect(document.activeElement).toBe(controls.at(-1))
	fireEvent.keyDown(document, { key: 'Tab' })
	expect(document.activeElement).toBe(close)
	fireEvent.click(close)
	expect(screen.queryByRole('dialog')).toBeNull()
})

test('Escape in a snapshot rename stops editing but keeps the dialog open and the draft', async () => {
	memories = [capture('two', 'Barn'), capture('one', 'Cabin')]
	page()
	fireEvent.click(await screen.findByRole('button', { name: 'Manage Barn' }))
	const dialog = await screen.findByRole('dialog', { name: 'Barn' })
	fireEvent.click(within(dialog).getByRole('button', { name: 'Rename Cabin' }))
	fireEvent.change(within(dialog).getByLabelText('Memory name'), { target: { value: 'Cab' } })
	fireEvent.keyDown(within(dialog).getByLabelText('Memory name'), { key: 'Escape' })
	expect(screen.getByRole('dialog', { name: 'Barn' })).toBeTruthy()
	expect(within(dialog).queryByLabelText('Memory name')).toBeNull()
	expect(within(dialog).getByText('Draft')).toBeTruthy()
	expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Rename Cabin' }))
	fireEvent.keyDown(document, { key: 'Escape' })
	expect(screen.queryByRole('dialog')).toBeNull()
	fireEvent.click(screen.getByRole('button', { name: 'Manage Barn' }))
	const reopened = await screen.findByRole('dialog', { name: 'Barn' })
	expect(within(reopened).getByText('Draft')).toBeTruthy()
	fireEvent.click(within(reopened).getByRole('button', { name: 'Rename Cabin' }))
	expect(within(reopened).getByLabelText('Memory name')).toHaveProperty('value', 'Cab')
})
test('a parent re-render (the 12 s refresh) never moves focus or the caret out of a dialog field', async () => {
	memories = [capture('two', 'Barn'), capture('one', 'Cabin')]
	const dialogProps = {
		title: 'Barn',
		memories,
		target: { tab: 'snapshots', id: 'two' } as DialogTarget,
		onTarget: vi.fn(),
		onChanged: vi.fn(),
		onTrashed: vi.fn(),
	}
	const view = render(
		<MemoryRouter>
			<GalleryDialog {...dialogProps} onClose={() => undefined} />
		</MemoryRouter>
	)
	fireEvent.click(screen.getByRole('button', { name: 'Rename Cabin' }))
	const field = screen.getByLabelText('Memory name') as HTMLInputElement
	fireEvent.change(field, { target: { value: 'Cabin by the lake' } })
	field.setSelectionRange(5, 5)
	view.rerender(
		<MemoryRouter>
			<GalleryDialog {...dialogProps} memories={structuredClone(memories)} onClose={() => undefined} />
		</MemoryRouter>
	)
	expect(document.activeElement).toBe(field)
	expect([field.selectionStart, field.selectionEnd]).toEqual([5, 5])
	view.unmount()

	const server = { key: 'world', name: 'World', captures: memories, areas: [] }
	const sheet = render(
		<MemoryRouter>
			<ServerSheet server={server} name="World" onRename={vi.fn()} onClose={() => undefined} />
		</MemoryRouter>
	)
	const name = screen.getByLabelText('World name') as HTMLInputElement
	name.focus()
	fireEvent.change(name, { target: { value: 'Worldwide' } })
	name.setSelectionRange(3, 3)
	sheet.rerender(
		<MemoryRouter>
			<ServerSheet server={{ ...server }} name="World" onRename={vi.fn()} onClose={() => undefined} />
		</MemoryRouter>
	)
	expect(document.activeElement).toBe(name)
	expect([name.selectionStart, name.selectionEnd]).toEqual([3, 3])
})
test('a saved snapshot name shows at once, before the refreshed list brings it back', async () => {
	memories = [capture('two', 'Barn'), capture('one', 'Cabin')]
	render(
		<MemoryRouter>
			<GalleryDialog
				title="Barn"
				memories={memories}
				target={{ tab: 'snapshots', id: 'two' }}
				onTarget={vi.fn()}
				onChanged={vi.fn()}
				onTrashed={vi.fn()}
				onClose={vi.fn()}
			/>
		</MemoryRouter>
	)
	fireEvent.click(screen.getByRole('button', { name: 'Rename Cabin' }))
	fireEvent.change(screen.getByLabelText('Memory name'), { target: { value: 'Shed' } })
	fireEvent.submit(screen.getByLabelText('Memory name').closest('form') as HTMLFormElement)
	await screen.findByText('Saved')
	expect(screen.getByText('Shed').tagName).toBe('STRONG')
	expect(screen.queryByText('Cabin')).toBeNull()
	fireEvent.click(screen.getByRole('button', { name: 'Rename Shed' }))
	expect(screen.getByLabelText('Memory name')).toHaveProperty('value', 'Shed')
	expect(screen.queryByText('Draft, not saved yet')).toBeNull()
})
test('the server name keeps its draft across closing the sheet, can discard it, and confirms a save', async () => {
	page()
	fireEvent.click(await screen.findByRole('button', { name: 'Rename World' }))
	let sheet = screen.getByRole('dialog', { name: 'World' })
	expect(within(sheet).getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true)
	fireEvent.change(within(sheet).getByLabelText('World name'), { target: { value: 'Friends' } })
	expect(within(sheet).getByText('Draft, not saved yet')).toBeTruthy()
	fireEvent.keyDown(document, { key: 'Escape' })
	expect(screen.queryByRole('dialog')).toBeNull()
	expect(screen.getByRole('heading', { level: 3, name: 'World' })).toBeTruthy()
	// The tile shows that an unsaved name waits behind its pencil.
	expect(
		within(screen.getByRole('heading', { level: 3, name: 'World' }).parentElement as HTMLElement).getByText('Draft')
	).toBeTruthy()

	fireEvent.click(screen.getByRole('button', { name: 'Rename World' }))
	sheet = screen.getByRole('dialog', { name: 'World' })
	expect(within(sheet).getByLabelText('World name')).toHaveProperty('value', 'Friends')
	expect(within(sheet).getByText('Draft, not saved yet')).toBeTruthy()
	fireEvent.click(within(sheet).getByRole('button', { name: 'Discard draft' }))
	expect(within(sheet).getByLabelText('World name')).toHaveProperty('value', 'World')
	expect(within(sheet).queryByText('Draft, not saved yet')).toBeNull()

	// An empty name saves nothing, neither from the button nor from Enter.
	fireEvent.change(within(sheet).getByLabelText('World name'), { target: { value: '  ' } })
	expect(within(sheet).getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true)
	fireEvent.submit(within(sheet).getByLabelText('World name').closest('form') as HTMLFormElement)
	expect(within(sheet).getByRole('status').textContent).toBe('')
	fireEvent.change(within(sheet).getByLabelText('World name'), { target: { value: ' Friends SMP ' } })
	fireEvent.submit(within(sheet).getByLabelText('World name').closest('form') as HTMLFormElement)
	expect(screen.getByRole('dialog', { name: 'Friends SMP' })).toBeTruthy()
	expect(within(sheet).getByRole('status').textContent).toBe('Saved')
	expect(within(sheet).queryByText('Draft, not saved yet')).toBeNull()
	expect(localStorage.getItem('minemories-form-drafts')).toBeNull()
	fireEvent.keyDown(document, { key: 'Escape' })
	expect(screen.getByRole('heading', { level: 3, name: 'Friends SMP' })).toBeTruthy()
	expect(screen.queryByText('Draft')).toBeNull()
})

test('a late trash listing cannot resurrect a capture that has just been restored', async () => {
	const deleted = {
		...capture(),
		deletedAt: new Date().toISOString(),
		purgeAt: new Date(Date.now() + 86400000).toISOString(),
	}
	memories = []
	trash = [deleted]
	const request = deferred<typeof trash>()
	mocks.trashList.mockReturnValueOnce(request.promise)
	page()
	fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
	await screen.findByRole('region', { name: 'Trash' })
	fireEvent.click(screen.getByRole('button', { name: '↩ Restore' }))
	await waitFor(() => expect(screen.queryByRole('region', { name: 'Trash' })).toBeNull())
	await act(async () => request.resolve([deleted]))
	expect(screen.queryByRole('region', { name: 'Trash' })).toBeNull()
	expect(screen.getByRole('button', { name: /^World/ })).toBeTruthy()
})

test('changing the shared capture discards the old link even if creation finishes late', async () => {
	const request = deferred<{ urlPath: string }>()
	mocks.createShare.mockReturnValueOnce(request.promise)
	const view = render(
		<MemoryRouter>
			<SharePanel memoryId="one" />
		</MemoryRouter>
	)
	fireEvent.click(await screen.findByRole('button', { name: 'Create a link' }))
	view.rerender(
		<MemoryRouter>
			<SharePanel memoryId="two" />
		</MemoryRouter>
	)
	await screen.findByRole('button', { name: 'Create a link' })
	await act(async () => request.resolve({ urlPath: '/share/obsolete' }))
	expect(screen.queryByLabelText('Share link')).toBeNull()
	fireEvent.click(screen.getByRole('button', { name: 'Create a link' }))
	await screen.findByLabelText('Share link')
	expect(mocks.createShare).toHaveBeenLastCalledWith({ id: 'two', scope: 'memory' })
})

test('a slow automatic refresh is not duplicated and its timer stops on exit', async () => {
	vi.useFakeTimers()
	const request = deferred<ReturnType<typeof capture>[]>()
	mocks.list.mockReturnValueOnce(request.promise)
	const view = page()
	await act(async () => {
		await vi.advanceTimersByTimeAsync(25000)
	})
	expect(mocks.list).toHaveBeenCalledTimes(1)
	await act(async () => request.resolve([capture()]))
	await act(async () => {
		await vi.advanceTimersByTimeAsync(12000)
	})
	expect(mocks.list).toHaveBeenCalledTimes(2)
	view.unmount()
	await act(async () => {
		await vi.advanceTimersByTimeAsync(24000)
	})
	expect(mocks.list).toHaveBeenCalledTimes(2)
})

test('a snapshot is downloaded as a GLB from its details sheet and from the snapshot list', async () => {
	const { CaptureRestorationRequired } = await import('../lib/capture-file')
	memories = [capture('two', 'Barn'), capture('one', 'Cabin')]
	const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
	URL.createObjectURL = vi.fn(() => 'blob:glb')
	URL.revokeObjectURL = vi.fn()
	mocks.download.mockResolvedValue(new File(['glTF'], 'Barn.glb'))
	const props = { title: 'Barn', memories, onTarget: vi.fn(), onClose: vi.fn(), onChanged: vi.fn(), onTrashed: vi.fn() }
	const view = render(
		<MemoryRouter>
			<GalleryDialog {...props} target={{ tab: 'details', id: 'two' }} />
		</MemoryRouter>
	)
	fireEvent.click(screen.getByRole('button', { name: 'Download (for Blender)' }))
	await waitFor(() => expect(click).toHaveBeenCalledOnce())
	expect(mocks.download).toHaveBeenCalledWith(
		expect.stringContaining('/api/memories/two/file'),
		'Barn.glb',
		expect.anything()
	)
	mocks.download.mockRejectedValueOnce(
		new CaptureRestorationRequired({
			state: 'cold',
			readyObjects: 0,
			totalObjects: 1,
			restorationAvailable: true,
			retryAfterSeconds: 5,
		})
	)
	view.rerender(
		<MemoryRouter>
			<GalleryDialog {...props} target={{ tab: 'snapshots', id: 'two' }} />
		</MemoryRouter>
	)
	fireEvent.click(screen.getByRole('button', { name: 'Download (for Blender): Cabin' }))
	await waitFor(() => expect(mocks.notify).toHaveBeenCalledWith(expect.stringContaining('archived')))
	mocks.download.mockRejectedValueOnce(new Error('network'))
	fireEvent.click(screen.getByRole('button', { name: 'Download (for Blender): Cabin' }))
	await waitFor(() => expect(mocks.notify).toHaveBeenCalledWith('Could not download this memory.'))
	click.mockRestore()
})

test('a stack shows the latest available preview, lazily, and the placeholder when none exists', async () => {
	const older: ReturnType<typeof capture> = capture('older', 'Cabin')
	older.createdAt = '2026-10-01T12:00:00Z'
	;(older.metadata as { thumbnail: string | null }).thumbnail = 'data:image/png;base64,OLD'
	const newer = capture('newer', 'Cabin')
	newer.createdAt = '2026-10-02T12:00:00Z'
	memories = [older, newer]
	const view = page()
	await expand()
	const image = view.container.querySelector('.gallery-card img.gallery-cover-picture') as HTMLImageElement
	expect(image.getAttribute('src')).toBe('data:image/png;base64,OLD')
	expect(image.getAttribute('loading')).toBe('lazy')
	cleanup()
	memories = [newer]
	const bare = page()
	await expand()
	expect(bare.container.querySelector('.gallery-card img')).toBeNull()
	expect(bare.container.querySelector('.gallery-cover-empty')).not.toBeNull()
})

const worldKey = JSON.stringify(['world', 'World', '1'])
const chosen = 'data:image/jpeg;base64,Q0hPU0VO'

test('a server shows the name and the picture saved on the account, whatever capture is newest', async () => {
	memories = [
		{ ...capture('one'), metadata: { ...capture().metadata, icon: 'data:image/png;base64,SUNPTg==' } },
		{ ...capture('two', 'Newer'), createdAt: '2026-10-05T12:00:00Z' },
	]
	mocks.serverProfiles.mockResolvedValue([{ key: worldKey, name: 'Our town', cover: chosen }])
	page()
	expect(await screen.findByRole('heading', { level: 3, name: 'Our town' })).toBeTruthy()
	expect(document.querySelector('.gallery-server-picture')?.getAttribute('src')).toBe(chosen)
	expect(document.querySelector('.gallery-server-picture')?.classList.contains('is-icon')).toBe(false)
})

test('a name kept in this browser moves to the account once, then the browser forgets it', async () => {
	localStorage.setItem('minemories-stack-names', JSON.stringify({ [`${worldKey}/#server`]: 'Old local name' }))
	page()
	expect(await screen.findByRole('heading', { level: 3, name: 'Old local name' })).toBeTruthy()
	expect(mocks.renameServer).toHaveBeenCalledWith({ key: worldKey, name: 'Old local name' })
	// The name shows before the account has it: the browser forgets it once it is saved.
	await waitFor(() => expect(localStorage.getItem('minemories-stack-names')).toBe('{}'))
	// An account name wins over a stale local one, which is forgotten without being sent.
	cleanup()
	mocks.renameServer.mockClear()
	localStorage.setItem('minemories-stack-names', JSON.stringify({ [`${worldKey}/#server`]: 'Stale' }))
	mocks.serverProfiles.mockResolvedValue([{ key: worldKey, name: 'From the account', cover: null }])
	page()
	expect(await screen.findByRole('heading', { level: 3, name: 'From the account' })).toBeTruthy()
	// The heading may show from a first read, made before the captures are listed: the read that follows them forgets.
	await waitFor(() => expect(localStorage.getItem('minemories-stack-names')).toBe('{}'))
	expect(mocks.renameServer).not.toHaveBeenCalled()
})

test('renaming a server saves on the account; a refusal brings the previous name back and says so', async () => {
	// The account keeps each accepted name, as the API does: a gallery reload at any moment reads it back.
	const saved = new Map<string, string | null>()
	mocks.serverProfiles.mockImplementation(async () => [...saved].map(([key, name]) => ({ key, name, cover: null })))
	mocks.renameServer.mockImplementation(async (...args: unknown[]) => {
		const { key, name } = args[0] as { key: string; name: string | null }
		saved.set(key, name)
		return { ok: true as const }
	})
	page()
	fireEvent.click(await screen.findByRole('button', { name: 'Rename World' }))
	const sheet = screen.getByRole('dialog', { name: 'World' })
	fireEvent.change(within(sheet).getByLabelText('World name'), { target: { value: 'Friends' } })
	fireEvent.submit(within(sheet).getByLabelText('World name').closest('form') as HTMLFormElement)
	expect(mocks.renameServer).toHaveBeenCalledWith({ key: worldKey, name: 'Friends' })
	fireEvent.keyDown(document, { key: 'Escape' })
	expect(screen.getByRole('heading', { level: 3, name: 'Friends' })).toBeTruthy()
	mocks.renameServer.mockRejectedValueOnce(new Error('offline'))
	fireEvent.click(screen.getByRole('button', { name: 'Rename Friends' }))
	const again = screen.getByRole('dialog', { name: 'Friends' })
	fireEvent.change(within(again).getByLabelText('World name'), { target: { value: 'Lost' } })
	fireEvent.submit(within(again).getByLabelText('World name').closest('form') as HTMLFormElement)
	fireEvent.keyDown(document, { key: 'Escape' })
	expect(await screen.findByRole('heading', { level: 3, name: 'Friends' })).toBeTruthy()
	expect(mocks.notify).toHaveBeenCalledWith('Could not rename this world.')
	// A gallery reload re-reads the profiles from the account, which kept the last accepted name.
	fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
	await waitFor(() => expect(mocks.serverProfiles).toHaveBeenCalledTimes(2))
	await act(async () => {
		await mocks.serverProfiles.mock.results[1]?.value
	})
	expect(screen.getByRole('heading', { level: 3, name: 'Friends' })).toBeTruthy()
})
