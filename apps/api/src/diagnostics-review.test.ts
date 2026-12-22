import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { ApiDiagnostic, ModDiagnostic } from '@minemories/api-contract'
import { diagnosticsPolicy } from './diagnostics-policy'
import { DiagnosticsReview } from './diagnostics-review'
import { DiagnosticsStore } from './diagnostics-store'

function fixture() {
	const database = new Database(':memory:')
	database.exec('CREATE TABLE devices(id TEXT PRIMARY KEY, revoked_at INTEGER)')
	const store = new DiagnosticsStore(database, { ...diagnosticsPolicy({}), perHour: 20 })
	const review = new DiagnosticsReview(store, new Set(['operator']))
	function add(overrides: Partial<ModDiagnostic> = {}, deviceId = randomUUID()) {
		database.query('INSERT OR IGNORE INTO devices VALUES (?, NULL)').run(deviceId)
		const permit = store.beginConsent(deviceId) as string
		const report: ModDiagnostic = {
			id: randomUUID(),
			occurredAt: new Date().toISOString(),
			source: 'mod',
			phase: 'capture',
			versions: { mod: '0.2.1-beta.1', minecraft: '1.21.1', loader: 'neoforge-21.1.248' },
			correlationId: randomUUID(),
			exception: {
				type: 'java.io.IOException',
				frames: [{ className: 'dev.minemories.core.GlbScene', methodName: 'write' }],
			},
			breadcrumbs: [{ step: 'capture_failed', elapsedMs: 10 }],
			...overrides,
		}
		expect(store.accept({ id: deviceId, userId: 'player' }, report, permit)).toBe('accepted')
		return { report, deviceId, permit }
	}
	return { database, store, review, add }
}

test('operator permission is separate from gallery moderation and checked before every read or mutation', () => {
	const f = fixture()
	f.add()
	expect(f.review.allowed(null)).toBe(false)
	expect(f.review.allowed('gallery-moderator')).toBe(false)
	expect(f.review.allowed('operator')).toBe(true)
	for (const user of [null, 'player', 'gallery-moderator']) {
		expect(() => f.review.list(user, { state: 'all', page: 0 })).toThrow()
		expect(() => f.review.detail(user, 'a'.repeat(64), 0)).toThrow()
		expect(() => f.review.update(user, { fingerprint: 'a'.repeat(64), state: 'resolved', revision: 1 })).toThrow()
	}
	f.database.close()
})

test('groups duplicate failures with full sanitized details; filters select the correct version, phase and source', () => {
	const f = fixture()
	f.add()
	f.add({ versions: { mod: '0.1.0', minecraft: '1.21.1', loader: 'neoforge-21.1.248' } })
	f.add({ phase: 'crash', breadcrumbs: [{ step: 'client_crashed', elapsedMs: 0 }] })
	const groups = f.review.list('operator', { state: 'open', page: 0 })
	expect(groups.items).toHaveLength(2)
	const capture = groups.items.find(item => item.lastReport.phase === 'capture') as (typeof groups.items)[number]
	expect(capture).toMatchObject({ count: 2, devices: 2, state: 'open', revision: 2 })
	expect(
		f.review.list('operator', { state: 'open', version: '0.2.1-beta.1', phase: 'capture', source: 'mod', page: 0 })
			.items[0]
	).toMatchObject({ count: 1, lastReport: { versions: { mod: '0.2.1-beta.1' } } })
	expect(f.review.list('operator', { state: 'all', version: 'nonexistent', page: 0 }).items).toHaveLength(0)
	expect(f.review.list('operator', { state: 'all', source: 'api', page: 0 }).items).toHaveLength(0)
	const detail = f.review.detail('operator', capture.fingerprint, 0)
	expect(detail.items).toHaveLength(2)
	expect(detail.items[0]?.report.exception.type).toBe('java.io.IOException')
	expect(detail.hasMore).toBe(false)
	expect(() => f.review.detail('operator', 'a'.repeat(64), 0)).toThrow('Not Found')
	f.database.close()
})

test('triage persists across restarts, rejects stale edits, reopens resolved recurrences and retains ignored status', () => {
	const f = fixture()
	const added = f.add()
	const first = f.review.list('operator', { state: 'all', page: 0 }).items[0] as NonNullable<
		ReturnType<typeof f.review.list>['items'][number]
	>
	expect(
		f.review.update('operator', { fingerprint: first.fingerprint, state: 'resolved', revision: first.revision })
	).toEqual({ ok: true })
	expect(f.review.list('operator', { state: 'open', page: 0 }).items).toHaveLength(0)
	expect(() =>
		f.review.update('operator', { fingerprint: first.fingerprint, state: 'ignored', revision: first.revision })
	).toThrow('Diagnostics changed')
	const restarted = new DiagnosticsStore(f.database, f.store.policy)
	const otherReview = new DiagnosticsReview(restarted, new Set(['operator']))
	expect(otherReview.detail('operator', first.fingerprint, 0).issue.state).toBe('resolved')
	f.add()
	const recurrence = otherReview.detail('operator', first.fingerprint, 0).issue
	expect(recurrence.state).toBe('open')
	expect(() => otherReview.update('operator', { ...first, state: 'resolved' })).toThrow()
	otherReview.update('operator', { ...recurrence, state: 'in_progress' })
	let current = otherReview.detail('operator', first.fingerprint, 0).issue
	expect(current.state).toBe('in_progress')
	otherReview.update('operator', { ...current, state: 'ignored' })
	f.add()
	current = otherReview.detail('operator', first.fingerprint, 0).issue
	expect(current.state).toBe('ignored')
	expect(restarted.accept({ id: added.deviceId, userId: 'player' }, added.report, added.permit)).toBe('duplicate')
	expect(otherReview.detail('operator', first.fingerprint, 0).issue.revision).toBe(current.revision)
	expect(() => otherReview.update('operator', { fingerprint: 'a'.repeat(64), state: 'resolved', revision: 1 })).toThrow(
		'Not Found'
	)
	f.database.close()
})

test('group and occurrence pagination are bounded and deterministic', () => {
	const f = fixture()
	for (let index = 0; index < 27; index++)
		f.add({
			exception: {
				type: 'java.io.IOException',
				frames: [{ className: 'dev.minemories.core.GlbScene', methodName: `write${index}` }],
			},
		})
	expect(f.review.list('operator', { state: 'all', page: 0 })).toMatchObject({ hasMore: true })
	expect(f.review.list('operator', { state: 'all', page: 0 }).items).toHaveLength(25)
	expect(f.review.list('operator', { state: 'all', page: 1 }).items).toHaveLength(2)
	for (let index = 0; index < 22; index++) f.add()
	const group = f.review.list('operator', { state: 'all', page: 0 }).items.find(item => item.count === 22)
	expect(group).toBeTruthy()
	const id = group?.fingerprint as string
	expect(f.review.detail('operator', id, 0)).toMatchObject({ hasMore: true })
	expect(f.review.detail('operator', id, 0).items).toHaveLength(20)
	expect(f.review.detail('operator', id, 1).items).toHaveLength(2)
	f.database.close()
})

test('withdrawal, revoked devices and retention remove reports and orphan triage metadata', () => {
	const f = fixture()
	const a = f.add()
	const b = f.add()
	f.store.purge(a.deviceId)
	expect(f.review.list('operator', { state: 'all', page: 0 }).items[0]?.count).toBe(1)
	f.database.query('UPDATE devices SET revoked_at = ? WHERE id = ?').run(Date.now(), b.deviceId)
	expect(f.review.list('operator', { state: 'all', page: 0 }).items).toHaveLength(0)
	expect(f.database.query('SELECT COUNT(*) AS count FROM diagnostic_issues').get()).toEqual({ count: 0 })
	f.add()
	f.database.query('UPDATE diagnostic_reports SET received_at = 1').run()
	expect(f.review.list('operator', { state: 'all', page: 0 }).items).toHaveLength(0)
	expect(f.database.query('SELECT COUNT(*) AS count FROM diagnostic_issues').get()).toEqual({ count: 0 })
	f.database.close()
})

test('existing API reports migrate into triage and preserve the actual API version', () => {
	const f = fixture()
	const { deviceId, permit } = f.add()
	const report: ApiDiagnostic = {
		id: randomUUID(),
		occurredAt: new Date().toISOString(),
		source: 'api',
		phase: 'upload',
		versions: { api: '0.2.1-beta.1' },
		correlationId: randomUUID(),
		exception: {
			type: 'TypeError',
			frames: [{ className: 'dev.minemories.api', methodName: 'storeMemory', fileName: 'storage.ts', lineNumber: 42 }],
		},
		breadcrumbs: [],
	}
	expect(f.store.accept({ id: deviceId, userId: 'player' }, report, permit)).toBe('accepted')
	f.database.exec('DELETE FROM diagnostic_issues')
	new DiagnosticsStore(f.database, f.store.policy)
	const result = f.review.list('operator', { state: 'all', source: 'api', version: '0.2.1-beta.1', page: 0 })
	expect(result.items[0]?.lastReport).toEqual(report)
	f.database.close()
})

test('third-party crashes can be filtered out, including reports older than the origin field', () => {
	const f = fixture()
	const foreign = {
		type: 'java.lang.IllegalStateException',
		frames: [{ className: 'net.minecraft.world.item.ItemStack', methodName: 'save' }],
	}
	f.add({ phase: 'crash', exception: foreign })
	f.add({
		phase: 'crash',
		exception: { ...foreign, frames: [{ className: 'net.neoforged.fml.ModLoader', methodName: 'postEvent' }] },
		context: { origin: 'other' },
	})
	// Our frame is below the reported ones: only the mod knows, and says so.
	f.add({
		phase: 'crash',
		exception: { ...foreign, frames: [{ className: 'java.lang.Thread', methodName: 'run' }] },
		context: { origin: 'minemories' },
	})
	f.add()
	const list = (origin?: 'minemories' | 'other') =>
		f.review
			.list('operator', { state: 'all', page: 0, origin })
			.items.map(item => item.lastReport.exception.frames[0]?.methodName)
	expect(list('other').sort()).toEqual(['postEvent', 'save'])
	expect(list('minemories').sort()).toEqual(['run', 'write'])
	expect(list()).toHaveLength(4)
	f.database.close()
})

test('only a crash can come from another mod', () => {
	const f = fixture()
	const { deviceId, permit } = f.add({
		phase: 'crash',
		exception: {
			type: 'java.lang.AbstractMethodError',
			frames: [{ className: 'net.neoforged.bus.ConsumerEventHandler', methodName: 'invoke' }],
		},
	})
	// Errors we caught ourselves: the frames kept, or an `origin` of `other`, do not make them another mod's.
	f.add({
		phase: 'error',
		exception: {
			type: 'java.lang.NullPointerException',
			frames: [{ className: 'java.util.Objects', methodName: 'a' }],
		},
	})
	f.add({
		phase: 'error',
		exception: { type: 'java.lang.ArithmeticException', frames: [{ className: 'java.lang.Math', methodName: 'b' }] },
		context: { origin: 'other' },
	})
	// An old mod's own upload failure: the frames that name it were cut off.
	f.add({
		phase: 'upload',
		exception: { type: 'java.net.ConnectException', frames: [{ className: 'java.net.Socket', methodName: 'connect' }] },
	})
	// An API error whose stack held no known source file.
	const report: ApiDiagnostic = {
		id: randomUUID(),
		occurredAt: new Date().toISOString(),
		source: 'api',
		phase: 'upload',
		versions: { api: '0.36.0-beta.1' },
		correlationId: randomUUID(),
		exception: { type: 'Error', frames: [] },
		breadcrumbs: [],
	}
	expect(f.store.accept({ id: deviceId, userId: 'player' }, report, permit)).toBe('accepted')
	const types = (origin: 'minemories' | 'other') =>
		f.review.list('operator', { state: 'all', page: 0, origin }).items.map(item => item.lastReport.exception.type)
	expect(types('other')).toEqual(['java.lang.AbstractMethodError'])
	expect(types('minemories').sort()).toEqual([
		'Error',
		'java.lang.ArithmeticException',
		'java.lang.NullPointerException',
		'java.net.ConnectException',
	])
	const crash = f.review.list('operator', { state: 'all', page: 0, phase: 'crash' }).items[0]
	expect(crash?.origin).toBe('other')
	expect(f.review.detail('operator', crash?.fingerprint as string, 0).issue.origin).toBe('other')
	expect(f.review.list('operator', { state: 'all', page: 0, source: 'api' }).items[0]?.origin).toBe('minemories')
	f.database.close()
})

const mixedReport = (mod: string, origin?: 'minemories' | 'other'): Partial<ModDiagnostic> => ({
	phase: 'crash',
	versions: { mod, minecraft: '1.21.1', loader: 'neoforge-21.1.248' },
	exception: {
		type: 'java.lang.NullPointerException',
		frames: [{ className: 'java.util.Objects', methodName: 'requireNonNull' }],
	},
	context: origin && { origin },
})
const ours = mixedReport('0.39.2', 'minemories')
const foreign = mixedReport('0.39.1', 'other')
const beforeOrigin = mixedReport('0.39.1')
test.each([
	['ours then another mod', [ours, foreign]],
	['another mod then ours', [foreign, ours]],
	['ours then a report without origin', [ours, beforeOrigin]],
	['a report without origin then ours', [beforeOrigin, ours]],
])('one Minemories report makes the whole group ours: %s', (_order, reports) => {
	const f = fixture()
	for (const report of reports) f.add(report)
	const list = (filters: { origin?: 'minemories' | 'other'; version?: string }) =>
		f.review.list('operator', { state: 'all', page: 0, ...filters }).items
	expect(list({ origin: 'other' })).toHaveLength(0)
	expect(list({ origin: 'minemories' })).toMatchObject([{ count: 2, origin: 'minemories' }])
	// Another filter may leave only the other mod's report: the group stays ours.
	expect(list({ version: '0.39.1' })).toMatchObject([{ count: 1, origin: 'minemories' }])
	expect(list({ version: '0.39.1', origin: 'other' })).toHaveLength(0)
	const fingerprint = list({})[0]?.fingerprint as string
	expect(f.review.detail('operator', fingerprint, 0).issue.origin).toBe('minemories')
	f.database.close()
})

test('a crash inside one of our mixins is ours, though the class is the game’s', () => {
	const f = fixture()
	f.add({
		phase: 'crash',
		exception: {
			type: 'java.lang.NullPointerException',
			frames: [{ className: 'net.minecraft.client.Minecraft', methodName: 'handler$zza000$minemories$frame' }],
		},
		context: { origin: 'other' },
	})
	const list = (origin?: 'minemories' | 'other') => f.review.list('operator', { state: 'all', page: 0, origin }).items
	expect(list('other')).toHaveLength(0)
	expect(list('minemories')).toMatchObject([{ count: 1, origin: 'minemories' }])
	f.database.close()
})
