import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { apiContract, type CaptureStorageAccess, minecraftHeadUrl, minecraftUsername } from '@minemories/api-contract'
import { implement, ORPCError, onError } from '@orpc/server'
import { RPCHandler } from '@orpc/server/fetch'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import * as z from 'zod'
import { AccountSecurity } from './account-security'
import { AdminAccounts } from './admin-accounts'
import { AdminAnalyticsReader } from './admin-analytics'
import { bootstrapAdministratorsFromEnvironment } from './admin-bootstrap'
import { AdminInsightsReader } from './admin-insights'
import { AdminJournalReader } from './admin-journal'
import { AdminMetrics } from './admin-metrics'
import { AdminRoles } from './admin-roles'
import { auth, billing, handleAuthRequest } from './auth'
import { BILLING_WEBHOOK_BODY_BYTES } from './billing'
import { AUTH_BODY_BYTES, RPC_BODY_BYTES, requestBodyLimit } from './body-limits'
import { recordCaptureOpening } from './capture-access'
import { openAuthorizedCapture } from './capture-downloads'
import { CaptureStorage } from './capture-storage'
import { variantCapture } from './capture-variants'
import { ColdStorageMaintenance } from './cold-storage-maintenance'
import { coldStorageInactiveDays } from './cold-storage-policy'
import { S3ColdStorageProvider } from './cold-storage-s3'
import { coldStorageConfiguration, database } from './database'
import { DiagnosticsReview } from './diagnostics-review'
import { diagnosticsRouter } from './diagnostics-routes'
import { diagnostics } from './diagnostics-state'
import { PublicDiscovery } from './discovery'
import { githubToken } from './github'
import { createGithubWebhook, githubWebhookSecret } from './github-webhook'
import { isGlbContainer } from './glb'
import { createInsightProxy, insightClientIp, insightConfiguration } from './insight-proxy'
import { createLinkCards } from './link-cards'
import { createMcpRoute } from './mcp'
import { parseMetadata } from './memory-metadata'
import { modDownloads } from './mod-downloads'
import { SITE_URL } from './mod-release'
import { createModUploads } from './mod-upload'
import { ObjectDeletionQueue } from './object-deletions'
import { CaptureArchivedError } from './object-tiers'
import type { MemoryMetadata } from './pairing'
import {
	addMemory,
	adoptMinecraftHead,
	checkPairingCode,
	createPairingCode,
	createShareLink,
	deleteMemory,
	emptyTrash,
	exchangePairingCode,
	getDeviceFromToken,
	getMemoryFile,
	getSharedMemory,
	getSharedPreview,
	getSharedWorld,
	hasPairedDevice,
	listMemories,
	listTrash,
	purgeDeletedMemories,
	recordShareOpening,
	renameMemory,
	restoreMemory,
	revokeShareLink,
	setMemoryThumbnail,
	shareStatus,
	trashMemory,
} from './pairing'
import { PairingAttemptLimiter, pairingAddress, readPairingBody } from './pairing-protection'
import { pendingResetEmails } from './password-reset'
import { RequestCounters } from './request-counters'
import { encodedCapture } from './response-encoding'
import { createRoadmap, WEBHOOK_CACHE_MS } from './roadmap'
import { roadmapSnapshotStore } from './roadmap-snapshot'
import { logApiFailure, recordApiFailure, requestCorrelation } from './safe-errors'
import { ServerProfiles } from './server-profiles'
import { discardMemoryUpload, readMemoryStream, removeMemory, storeMemory } from './storage'
import { accountStorageFits, accountStorageSummary } from './storage-quota'
import { s3Target } from './storage-s3'
import { TieredObjects } from './tiered-objects'
import { TimelapseFiles } from './timelapse-files'
import { TimelapseIndex } from './timelapse-index'
import { TimelapseMaintenance } from './timelapse-maintenance'
import { unsentBytes } from './unsent-bytes'
import { cleanupUploads, uploadRouter } from './uploads'
import { webOrigins } from './web-origins'

const port = Number(process.env.API_PORT ?? 3001)
const githubWebhook = githubWebhookSecret(process.env)
const roadmap = createRoadmap({
	token: githubToken(process.env),
	store: roadmapSnapshotStore(database),
	...(githubWebhook ? { ttlMs: WEBHOOK_CACHE_MS } : {}),
})
const MAX_MEMORY_BYTES = 100 * 1024 * 1024
/** Coolify kills the container 30 s after SIGTERM: the API exits before that, whatever is still running. */
const SHUTDOWN_LIMIT_MS = 25_000
const pairingCodePattern = /^\d{6}$/

interface ApiContext {
	userId: string | null
	correlationId: string
	sessionId: string | null
	headers: Headers
}

const os = implement(apiContract).$context<ApiContext>()
const accountSecurity = new AccountSecurity(database, (await auth.$context).password)
const adminRoles = new AdminRoles(database)
bootstrapAdministratorsFromEnvironment(database, adminRoles)
const adminMetrics = new AdminMetrics(database, adminRoles)
const requestCounters = new RequestCounters(database)
const adminJournal = new AdminJournalReader(database, adminRoles)
const adminInsights = new AdminInsightsReader(database, adminRoles)
const adminAnalytics = new AdminAnalyticsReader(database, adminRoles, requestCounters)
const adminAccounts = new AdminAccounts(database, adminRoles)
// Administrators (Better Auth accounts promoted in `user_roles`) are also the diagnostics operators and the public-gallery moderators.
const administrators = { has: (userId: string) => adminRoles.allowed(userId) }
const diagnosticsReview = new DiagnosticsReview(diagnostics, administrators)
const tieredObjects = new TieredObjects(database, { read: readMemoryStream, write: storeMemory }, removeMemory)
const objectDeletions = new ObjectDeletionQueue(database, (key, discardUpload) =>
	tieredObjects.remove(key, discardUpload ? discardMemoryUpload : removeMemory)
)
const temporalIndex = new TimelapseIndex(database)
const serverProfiles = new ServerProfiles(database)
const captureFiles = new TimelapseFiles(database, tieredObjects)
export const coldStorageMaintenance = coldStorageConfiguration
	? new ColdStorageMaintenance(
			database,
			new S3ColdStorageProvider(s3Target().client, coldStorageConfiguration),
			removeMemory,
			coldStorageInactiveDays(process.env.COLD_STORAGE_INACTIVE_DAYS)
		)
	: null
const captureStorage = new CaptureStorage(database, coldStorageMaintenance !== null)
export const timelapseMaintenance = new TimelapseMaintenance(database, captureFiles, objectDeletions)
const discovery = new PublicDiscovery(database, administrators)
function authenticated(context: ApiContext) {
	if (!context.userId) throw new ORPCError('UNAUTHORIZED')
	return context.userId
}
function accountIdentity(context: ApiContext) {
	const userId = authenticated(context)
	if (!context.sessionId) throw new ORPCError('UNAUTHORIZED')
	const origin = context.headers.get('origin')
	if (origin && !webOrigins.includes(origin)) throw new ORPCError('FORBIDDEN')
	return { userId, sessionId: context.sessionId }
}
function captureObjectKey(access: CaptureStorageAccess, context: ApiContext): string | null {
	if (access.kind === 'owner') return getMemoryFile(authenticated(context), access.id)?.object_key ?? null
	if (access.kind === 'shared') return getSharedMemory(access.token, access.snapshot)?.objectKey ?? null
	try {
		return discovery.file(access.id, context.userId).object_key
	} catch {
		return null
	}
}
function archivedAvailability(error: unknown, lookup: () => string | null) {
	if (!(error instanceof CaptureArchivedError)) return null
	try {
		return captureStorage.status(lookup)
	} catch {
		return null
	}
}
function shareTarget(userId: string, input: { id: string; scope: 'memory' | 'world' }) {
	return input.scope === 'world'
		? { scope: 'world' as const, worldKey: temporalIndex.worldKeyOf(userId, input.id) }
		: { scope: 'memory' as const }
}
const router = os.router({
	admin: {
		access: os.admin.access.handler(({ context }) => ({ allowed: adminRoles.allowed(context.userId) })),
		summary: os.admin.summary.handler(({ context, input }) => adminMetrics.summary(context.userId, input.hours)),
		users: os.admin.users.handler(({ context, input }) => adminRoles.users(context.userId, input)),
		insights: os.admin.insights.handler(({ context }) => adminInsights.read(context.userId)),
		analytics: os.admin.analytics.handler(({ context }) => adminAnalytics.read(context.userId)),
		journal: os.admin.journal.handler(({ context }) => adminJournal.read(context.userId)),
		storageRoles: os.admin.storageRoles.handler(({ context }) => adminRoles.storageRoles(context.userId)),
		setRoleStorage: os.admin.setRoleStorage.handler(({ context, input }) =>
			adminRoles.setRoleStorage(context.userId, input)
		),
		deleteUser: os.admin.deleteUser.handler(({ context, input }) => {
			const actorId = adminRoles.require(context.userId)
			return accountSecurity.confirmed(accountIdentity(context), input.currentPassword, () =>
				adminAccounts.deleteUser(actorId, input.userId)
			)
		}),
		audit: os.admin.audit.handler(({ context }) => adminRoles.audit(context.userId)),
		setRole: os.admin.setRole.handler(({ context, input }) => {
			const actorId = adminRoles.require(context.userId)
			return accountSecurity.confirmed(accountIdentity(context), input.currentPassword, () =>
				adminRoles.setRole(actorId, input)
			)
		}),
	},
	captureStorage: {
		status: os.captureStorage.status.handler(({ context, input }) =>
			captureStorage.status(() => captureObjectKey(input, context))
		),
		restore: os.captureStorage.restore.handler(({ context, input }) =>
			captureStorage.status(() => captureObjectKey(input, context), true)
		),
	},
	diagnostics: {
		access: os.diagnostics.access.handler(({ context }) => ({ allowed: diagnosticsReview.allowed(context.userId) })),
		list: os.diagnostics.list.handler(({ context, input }) => diagnosticsReview.list(context.userId, input)),
		detail: os.diagnostics.detail.handler(({ context, input }) =>
			diagnosticsReview.detail(context.userId, input.fingerprint, input.page)
		),
		update: os.diagnostics.update.handler(({ context, input }) => diagnosticsReview.update(context.userId, input)),
	},
	timelapse: {
		frames: os.timelapse.frames.handler(({ context, input }) => temporalIndex.frames(authenticated(context), input)),
		world: os.timelapse.world.handler(({ context, input }) =>
			temporalIndex.world(authenticated(context), input.memoryId)
		),
		shared: os.timelapse.shared.handler(({ input }) => {
			const world = getSharedWorld(input.token)
			if (!world) throw new ORPCError('NOT_FOUND')
			return world
		}),
	},
	discovery: {
		list: os.discovery.list.handler(({ context, input }) => discovery.list(context.userId, input)),
		review: os.discovery.review.handler(({ context, input }) => discovery.review(input.id, context.userId)),
		get: os.discovery.get.handler(({ context, input }) => discovery.get(input.id, context.userId)),
		publish: os.discovery.publish.handler(({ context, input }) => discovery.publish(authenticated(context), input)),
		status: os.discovery.status.handler(({ context, input }) =>
			discovery.status(authenticated(context), input.memoryId)
		),
		revoke: os.discovery.revoke.handler(({ context, input }) =>
			discovery.revoke(authenticated(context), input.memoryId)
		),
		vote: os.discovery.vote.handler(({ context, input }) =>
			discovery.vote(authenticated(context), input.id, input.voted)
		),
		report: os.discovery.report.handler(({ context, input }) =>
			discovery.report(authenticated(context), input.id, input.reason)
		),
		moderator: os.discovery.moderator.handler(({ context }) => ({ allowed: discovery.isModerator(context.userId) })),
		queueSummary: os.discovery.queueSummary.handler(({ context }) => discovery.queueSummary(context.userId)),
		queue: os.discovery.queue.handler(({ context, input }) => discovery.queue(context.userId, input)),
		moderate: os.discovery.moderate.handler(({ context, input }) =>
			discovery.moderate(context.userId, input.id, input.decision, input.reason)
		),
	},
	account: {
		changeName: os.account.changeName.handler(({ context, input }) => {
			const identity = accountIdentity(context)
			database.query('UPDATE user SET name=?,updatedAt=? WHERE id=?').run(input.name, Date.now(), identity.userId)
			return { ok: true as const }
		}),
		setMinecraftHead: os.account.setMinecraftHead.handler(({ context, input }) => {
			const identity = accountIdentity(context)
			// The URL is built here from a validated username: the client never chooses what an account image points to.
			const image = input.username === null ? null : minecraftHeadUrl(input.username)
			database.query('UPDATE user SET image=?,updatedAt=? WHERE id=?').run(image, Date.now(), identity.userId)
			return { ok: true as const }
		}),
		changeEmail: os.account.changeEmail.handler(({ context, input }) =>
			accountSecurity.changeEmail(accountIdentity(context), input)
		),
		changePassword: os.account.changePassword.handler(({ context, input }) =>
			accountSecurity.changePassword(accountIdentity(context), input)
		),
		storage: os.account.storage.handler(({ context }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			return accountStorageSummary(database, context.userId)
		}),
	},
	pairing: {
		create: os.pairing.create.handler(({ context }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			return createPairingCode(context.userId)
		}),
		check: os.pairing.check.handler(({ context, input }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			return checkPairingCode(context.userId, input.code)
		}),
		status: os.pairing.status.handler(({ context }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			return hasPairedDevice(context.userId)
		}),
	},
	memories: {
		list: os.memories.list.handler(({ context }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			return listMemories(context.userId)
		}),
		listTrash: os.memories.listTrash.handler(({ context }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			return listTrash(context.userId)
		}),
		rename: os.memories.rename.handler(({ context, input }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			if (!renameMemory(context.userId, input.id, input.name)) throw new ORPCError('NOT_FOUND')
			return { ok: true as const }
		}),
		trash: os.memories.trash.handler(({ context, input }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			if (!trashMemory(context.userId, input.id)) throw new ORPCError('NOT_FOUND')
			return { ok: true as const }
		}),
		restore: os.memories.restore.handler(({ context, input }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			if (!restoreMemory(context.userId, input.id)) throw new ORPCError('NOT_FOUND')
			return { ok: true as const }
		}),
		delete: os.memories.delete.handler(async ({ context, input }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			const objectKey = deleteMemory(context.userId, input.id)
			if (!objectKey) throw new ORPCError('NOT_FOUND')
			await objectDeletions.drain(objectKey)
			return { ok: true as const }
		}),
		emptyTrash: os.memories.emptyTrash.handler(({ context }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			const deleted = emptyTrash(context.userId).length
			// The rows are gone and their files queued: the store catches up in the background (and every minute after).
			if (deleted > 0) void objectDeletions.maintain()
			return { deleted }
		}),
		createShare: os.memories.createShare.handler(({ context, input }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			const link = createShareLink(context.userId, input.id, shareTarget(context.userId, input))
			if (!link) throw new ORPCError('NOT_FOUND')
			return { token: link.token, urlPath: `/share/${link.token}` }
		}),
		revokeShare: os.memories.revokeShare.handler(({ context, input }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			revokeShareLink(context.userId, input.id, shareTarget(context.userId, input))
			return { ok: true as const }
		}),
		shareStatus: os.memories.shareStatus.handler(({ context, input }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			return shareStatus(context.userId, input.id, shareTarget(context.userId, input))
		}),
		setThumbnail: os.memories.setThumbnail.handler(({ context, input }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			if (!setMemoryThumbnail(context.userId, input.id, input.thumbnail, input.icon ?? null))
				throw new ORPCError('NOT_FOUND')
			return { ok: true as const }
		}),
		serverProfiles: os.memories.serverProfiles.handler(({ context }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			return serverProfiles.list(context.userId)
		}),
		serverProfile: os.memories.serverProfile.handler(({ context, input }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			const profile = serverProfiles.forMemory(context.userId, input.id)
			if (!profile) throw new ORPCError('NOT_FOUND')
			return profile
		}),
		renameServer: os.memories.renameServer.handler(({ context, input }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			serverProfiles.rename(context.userId, input.key, input.name)
			return { ok: true as const }
		}),
		setCover: os.memories.setCover.handler(({ context, input }) => {
			if (!context.userId) throw new ORPCError('UNAUTHORIZED')
			if (!serverProfiles.setCover(context.userId, input.id, input.image, input.name)) throw new ORPCError('NOT_FOUND')
			return { ok: true as const }
		}),
	},
})

const rpcHandler = new RPCHandler(router, {
	interceptors: [onError((_error, options) => logApiFailure('rpc_failed', options.context.correlationId))],
})
async function countRequest(
	context: { req: { method: string; path: string }; res: { status: number } },
	next: () => Promise<void>
) {
	const started = performance.now()
	await next()
	requestCounters.record(context.req.method, context.req.path, context.res.status, performance.now() - started)
}
export const app = new Hono<{ Bindings: { peerAddress: string | undefined }; Variables: { correlationId: string } }>()
app.use('*', (context, next) => {
	const correlationId = requestCorrelation(context.req.raw)
	context.set('correlationId', correlationId)
	context.header('X-Minemories-Correlation', correlationId)
	// The API is never a search result: JSON, captures and JAR downloads stay out of every index.
	context.header('X-Robots-Tag', 'noindex, nofollow')
	return countRequest(context, next)
})
app.onError((_error, context) => {
	logApiFailure('request_failed', context.get('correlationId'))
	return context.json({ error: 'request_failed' }, 500)
})

// Mod JAR uploads (release tool, never a browser): mounted BEFORE CORS, so without CORS headers.
app.route('/downloads/upload', createModUploads({ onStored: () => modDownloads.invalidateIndex() }))
// GitHub webhook deliveries (server to server, never a browser): also mounted before CORS.
app.route('/api/github/webhook', createGithubWebhook({ secret: githubWebhook, onChange: roadmap.refreshSoon }))

// MCP endpoint (agents, never a browser): same release token as the uploads, also mounted BEFORE CORS.
app.route(
	'/mcp',
	createMcpRoute({
		database,
		memories: { rename: renameMemory, trash: trashMemory, restore: restoreMemory },
		admin: {
			roles: adminRoles,
			accounts: adminAccounts,
			metrics: adminMetrics,
			insights: adminInsights,
			diagnostics: diagnosticsReview,
			discovery,
		},
	})
)

app.use(
	'*',
	cors({
		origin: webOrigins,
		credentials: true,
		allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
		allowHeaders: [
			'Content-Type',
			'Authorization',
			'X-Memory-Name',
			'X-Memory-Metadata',
			'Upload-Offset',
			'X-Minemories-Correlation',
			'X-Minemories-Diagnostics-Consent',
			'X-Minemories-Diagnostics-Permit',
			// Cloudflare Turnstile token sent with email sign-up (auth-protection.ts).
			'X-Captcha-Response',
			// Umami's tracker, through the visit statistics proxy (insight-proxy.ts).
			'X-Umami-Cache',
			'X-Umami-Website-Id',
			'X-Umami-Hostname',
		],
		exposeHeaders: ['X-Minemories-Correlation', 'X-Minemories-Variant'],
	})
)

app.get('/api/auth-providers', context => context.json(Object.keys(auth.options.socialProviders ?? {})))

app.get('/healthz', context => context.json({ status: 'ok' as const }))
// Crawlers have nothing to read here; the site's own robots.txt lives on the web host.
// Link-preview cards are the one exception: some preview robots (X) read robots.txt before a card or its image.
app.get('/robots.txt', context => context.text('User-agent: *\nAllow: /api/cards/\nDisallow: /\n'))
app.route(
	'/api/cards',
	createLinkCards({
		shared: getSharedPreview,
		published: id => {
			try {
				const publication = discovery.get(id, null)
				return { title: publication.title, description: publication.description, image: publication.thumbnail }
			} catch {
				return null
			}
		},
		siteUrl: SITE_URL,
		apiUrl: (process.env.BETTER_AUTH_URL ?? 'http://localhost:3001').replace(/\/+$/, ''),
	})
)
app.route('/downloads', modDownloads)
app.route('/api/roadmap', roadmap)
// Visit statistics: the site's Umami tracker and collect endpoint, first-party (docs/features/visit-statistics.md).
const insight = insightConfiguration(process.env)
if (insight)
	app.route(
		'/api/insight',
		createInsightProxy({
			...insight,
			clientIp: (request, peerAddress) => insightClientIp(request, peerAddress, trustedProxies),
		})
	)
app.use('/api/auth/*', (context, next) =>
	requestBodyLimit(
		billing.config && context.req.path === '/api/auth/polar/webhooks' ? BILLING_WEBHOOK_BODY_BYTES : AUTH_BODY_BYTES
	)(context, next)
)
app.all('/api/auth/*', context => handleAuthRequest(context.req.raw))

app.use('/rpc/*', requestBodyLimit(RPC_BODY_BYTES))
app.use('/rpc/*', async (context, next) => {
	context.header('Cache-Control', 'private, no-store')
	const session = await auth.api.getSession({ headers: context.req.raw.headers })
	const { matched, response } = await rpcHandler.handle(context.req.raw, {
		prefix: '/rpc',
		context: {
			userId: session?.user.id ?? null,
			correlationId: context.get('correlationId'),
			sessionId: session?.session.id ?? null,
			headers: context.req.raw.headers,
		},
	})
	if (matched) return context.newResponse(response.body, response)
	return next()
})

const pairingLimiter = new PairingAttemptLimiter()
const trustedProxies = new Set(
	(process.env.TRUSTED_PROXY_IPS ?? '')
		.split(',')
		.map(address => address.trim())
		.filter(Boolean)
)
app.use('/api/mod/pair', (context, next) => {
	const address = pairingAddress(context.env?.peerAddress, context.req.raw.headers, trustedProxies)
	if (!pairingLimiter.allow(address, Date.now())) {
		return Promise.resolve(context.json({ error: 'too_many_attempts' }, 429, { 'Retry-After': '60' }))
	}
	return next()
})

app.post('/api/mod/pair', async context => {
	const body = await readPairingBody(context.req.raw)
	if (body.tooLarge) return context.json({ error: 'pairing_request_too_large' }, 413)
	const parsed = z
		.object({
			code: z.string().regex(pairingCodePattern),
			name: z.string().trim().min(1).max(80).optional(),
			minecraftUsername: minecraftUsername.optional(),
		})
		.safeParse(body.value)
	if (!parsed.success) return context.json({ error: 'invalid_pairing_code' }, 400)

	const paired = exchangePairingCode(parsed.data.code, parsed.data.name ?? 'Minecraft client')
	if (!paired) return context.json({ error: 'pairing_code_invalid_or_expired' }, 401)
	// First pairing of an account without a picture: use the player's head (an existing picture is never replaced).
	const device = parsed.data.minecraftUsername ? getDeviceFromToken(paired.deviceToken) : null
	if (device && parsed.data.minecraftUsername) adoptMinecraftHead(device.userId, parsed.data.minecraftUsername)
	return context.json(paired)
})

const accountName = (userId: string) =>
	(database.query('SELECT name FROM user WHERE id=?').get(userId) as { name: string } | null)?.name ?? null

app.get('/api/mod/status', context => {
	const authorization = context.req.header('authorization')
	const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : ''
	if (!token) return context.json({ error: 'unauthorized' }, 401)
	const device = getDeviceFromToken(token)
	if (!device) return context.json({ error: 'unauthorized' }, 401)
	context.header('Cache-Control', 'private, no-store')
	return context.json({
		paired: true,
		device: { id: device.id, name: device.name },
		account: { name: accountName(device.userId) },
		storage: accountStorageSummary(database, device.userId),
	})
})

app.use('/api/public/*', (context, next) => {
	context.header('Cache-Control', 'private, no-store')
	context.header('X-Content-Type-Options', 'nosniff')
	return next()
})
app.get('/api/public/:id/file', async context => {
	const session = await auth.api.getSession({ headers: context.req.raw.headers })
	const id = context.req.param('id')
	const lookup = () => {
		try {
			return discovery.file(id, session?.user.id ?? null).object_key
		} catch {
			return null
		}
	}
	if (!lookup()) return context.json({ error: 'memory_not_found' }, 404)
	try {
		const contents = await openAuthorizedCapture(captureFiles, lookup, context.req.raw.signal, () =>
			recordCaptureOpening(database, lookup())
		)
		if (!contents) return context.json({ error: 'memory_not_found' }, 404)
		const variant = await variantCapture(context.req.query('variant'), contents)
		const encoded = encodedCapture(context.req.header('Accept-Encoding'), variant.body)
		return context.body(Readable.toWeb(encoded.body) as unknown as ReadableStream, 200, {
			'Content-Type': 'model/gltf-binary',
			...variant.headers,
			...encoded.headers,
		})
	} catch (error) {
		const availability = archivedAvailability(error, lookup)
		if (availability) return context.json({ error: 'memory_restoration_required', availability }, 202)
		logApiFailure('public_download_failed', context.get('correlationId'))
		return context.json({ error: 'memory_storage_unavailable' }, 503)
	}
})

app.get('/api/shared/:token/file', async context => {
	context.header('Cache-Control', 'private, no-store')
	// Read once: Hono 5 resolves `req.param()` against the outer middleware once the handler has returned,
	// and the opening is recorded later, when the stream delivers its first chunk.
	const token = context.req.param('token')
	const snapshot = context.req.query('snapshot')
	const sharedKey = () => getSharedMemory(token, snapshot)?.objectKey ?? null
	const shared = getSharedMemory(token, snapshot)
	if (!shared) return context.json({ error: 'memory_not_found' }, 404)

	try {
		const contents = await openAuthorizedCapture(captureFiles, sharedKey, context.req.raw.signal, () =>
			recordCaptureOpening(database, sharedKey())
		)
		if (!contents) return context.json({ error: 'memory_not_found' }, 404)
		const variant = await variantCapture(context.req.query('variant'), contents)
		const encoded = encodedCapture(context.req.header('Accept-Encoding'), variant.body)
		return context.body(Readable.toWeb(encoded.body) as unknown as ReadableStream, 200, {
			'Content-Type': 'model/gltf-binary',
			...variant.headers,
			'Cache-Control': 'private, no-store',
			...encoded.headers,
		})
	} catch (error) {
		const availability = archivedAvailability(error, sharedKey)
		if (availability) return context.json({ error: 'memory_restoration_required', availability }, 202)
		logApiFailure('shared_download_failed', context.get('correlationId'))
		return context.json({ error: 'memory_storage_unavailable' }, 503)
	}
})

app.get('/api/shared/:token', context => {
	const shared = getSharedMemory(context.req.param('token'), context.req.query('snapshot'))
	if (!shared) return context.json({ error: 'memory_not_found' }, 404)
	// Switching snapshots inside a world link repeats this request with `snapshot`; only the first open counts.
	if (!context.req.query('snapshot')) recordShareOpening(context.req.param('token'))
	const { objectKey, ...publicMemory } = shared
	context.header('Cache-Control', 'private, no-store')
	return context.json(publicMemory)
})

app.get('/api/memories/:id/file', async context => {
	context.header('Cache-Control', 'private, no-store')
	const session = await auth.api.getSession({ headers: context.req.raw.headers })
	if (!session) return context.json({ error: 'unauthorized' }, 401)

	// Read once, see `/api/shared/:token/file`.
	const id = context.req.param('id')
	const memoryKey = () => getMemoryFile(session.user.id, id)?.object_key ?? null
	const memory = getMemoryFile(session.user.id, id)
	if (!memory) return context.json({ error: 'memory_not_found' }, 404)

	try {
		const contents = await openAuthorizedCapture(captureFiles, memoryKey, context.req.raw.signal, () =>
			recordCaptureOpening(database, memoryKey())
		)
		if (!contents) return context.json({ error: 'memory_not_found' }, 404)
		const variant = await variantCapture(context.req.query('variant'), contents)
		const encoded = encodedCapture(context.req.header('Accept-Encoding'), variant.body)
		return context.body(Readable.toWeb(encoded.body) as unknown as ReadableStream, 200, {
			'Content-Type': 'model/gltf-binary',
			...variant.headers,
			'Cache-Control': 'private, no-store',
			...encoded.headers,
		})
	} catch (error) {
		const availability = archivedAvailability(error, memoryKey)
		if (availability) return context.json({ error: 'memory_restoration_required', availability }, 202)
		logApiFailure('memory_download_failed', context.get('correlationId'))
		return context.json({ error: 'memory_storage_unavailable' }, 503)
	}
})

function splitModImages(metadata: MemoryMetadata): void {
	if (metadata.icon === null && metadata.thumbnail !== null) {
		metadata.icon = metadata.thumbnail
		metadata.thumbnail = null
	}
}

app.route('/api/mod/uploads', uploadRouter)
app.route('/api/mod/diagnostics', diagnosticsRouter)

function reserveLegacyStorage(objectKey: string, userId: string, size: number): boolean {
	return database
		.transaction(() => {
			if (!accountStorageFits(database, userId, size)) return false
			database
				.query(
					'INSERT INTO object_deletions (object_key, created_at, user_id, size, discard_upload) VALUES (?, ?, ?, ?, 1)'
				)
				.run(objectKey, Date.now(), userId, size)
			return true
		})
		.immediate()
}

function captureName(requestedName: string | undefined, metadata: MemoryMetadata): string {
	const rawName =
		requestedName && requestedName !== 'Minecraft capture'
			? requestedName
			: (metadata.worldName ?? metadata.serverName ?? 'Minecraft memory')
	return (
		rawName
			.replace(/\p{Cc}/gu, '')
			.trim()
			.slice(0, 80) || 'Minecraft memory'
	)
}

app.post('/api/mod/memories', async context => {
	const authorization = context.req.header('authorization')
	const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : ''
	const device = token ? getDeviceFromToken(token) : null
	if (!device) return context.json({ error: 'unauthorized' }, 401)

	const declaredSize = Number(context.req.header('content-length') ?? 0)
	if (declaredSize > MAX_MEMORY_BYTES) return context.json({ error: 'memory_too_large' }, 413)
	const contentType = context.req.header('content-type')?.split(';')[0]
	if (contentType !== 'model/gltf-binary' && contentType !== 'application/octet-stream') {
		return context.json({ error: 'unsupported_media_type' }, 415)
	}
	const contents = Buffer.from(await context.req.arrayBuffer())
	const contentError = await validateGlb(contents)
	if (contentError) return context.json({ error: contentError.error }, contentError.status)
	const metadata = parseMetadata(context.req.header('x-memory-metadata'))
	if (!metadata) return context.json({ error: 'invalid_memory_metadata' }, 400)
	splitModImages(metadata)

	const id = randomUUID()
	const objectKey = `${device.userId}/${id}.glb`
	const name = captureName(context.req.header('x-memory-name'), metadata)

	const release = objectDeletions.hold(objectKey)
	try {
		const reserved = reserveLegacyStorage(objectKey, device.userId, contents.byteLength)
		if (!reserved) return context.json({ error: 'storage_quota_exceeded' }, 413)
		await storeMemory(objectKey, contents)
		database
			.transaction(() => {
				addMemory({
					id,
					userId: device.userId,
					deviceId: device.id,
					name,
					objectKey,
					size: contents.byteLength,
					metadata,
				})
				database.query('DELETE FROM object_deletions WHERE object_key = ?').run(objectKey)
			})
			.immediate()
	} catch (error) {
		release()
		await objectDeletions.drain(objectKey).catch(() => undefined)
		recordApiFailure(context.req.raw, error)
		logApiFailure('memory_upload_failed', context.get('correlationId'))
		return context.json({ error: 'memory_storage_unavailable' }, 503)
	} finally {
		release()
	}

	return context.json({ id, name, size: contents.byteLength }, 201)
})

async function validateGlb(contents: Buffer): Promise<{ error: string; status: 400 | 413 } | null> {
	if (contents.byteLength === 0) return { error: 'invalid_memory_size', status: 400 }
	if (contents.byteLength > MAX_MEMORY_BYTES) return { error: 'invalid_memory_size', status: 413 }
	if (!(await isGlbContainer(contents))) return { error: 'invalid_glb', status: 400 }
	return null
}

export function fetchApi(request: Request, server: { requestIP(request: Request): { address: string } | null }) {
	return app.fetch(request, { peerAddress: server.requestIP(request)?.address })
}

if (import.meta.main) {
	const server = Bun.serve({
		port,
		fetch: fetchApi,
		maxRequestBodySize: MAX_MEMORY_BYTES,
	})
	let uploadCleanup: Promise<void> | null = null
	function maintainUploads(): Promise<void> {
		uploadCleanup ??= cleanupUploads()
			.catch(() => logApiFailure('upload_cleanup_failed'))
			.finally(() => {
				uploadCleanup = null
			})
		return uploadCleanup
	}
	void maintainUploads()
	console.warn(`Minemories API ready at ${server.url}`)

	purgeDeletedMemories()
	void objectDeletions.maintain()
	void timelapseMaintenance.maintain()
	void coldStorageMaintenance?.maintain()
	const intervals = [
		setInterval(() => void timelapseMaintenance.maintain(), 5000),
		setInterval(() => void coldStorageMaintenance?.maintain(), 60_000),
		setInterval(() => void maintainUploads(), 3_600_000),
		setInterval(() => void objectDeletions.maintain(), 60_000),
		setInterval(() => purgeDeletedMemories(), 3_600_000),
		setInterval(() => diagnostics.cleanup(), 3_600_000),
	]
	let shutdownPromise: Promise<void> | null = null
	const finishWork = async () => {
		await Promise.all([
			timelapseMaintenance.stop(),
			coldStorageMaintenance?.stop(),
			objectDeletions.stop(),
			uploadCleanup,
		])
		// The proxy keeps sending requests here until the process exits, so the port stays open while one is running:
		// closing it first would answer 502 to the other visitors.
		// biome-ignore lint/performance/noAwaitInLoops: Bun has no event for the last request, so this polls.
		while (server.pendingRequests > 0 || pendingResetEmails() > 0 || unsentBytes(port) > 0) await Bun.sleep(50)
		await server.stop()
	}
	const stopApi = async () => {
		for (const interval of intervals) clearInterval(interval)
		await Promise.race([
			finishWork(),
			Bun.sleep(SHUTDOWN_LIMIT_MS).then(() =>
				console.warn('Stopping with unfinished requests: the time limit is over.')
			),
		])
		// SQLite transactions are synchronous, so none can be half done here. Exit at once: what is still running would
		// write to a closed database.
		database.close()
		process.exit(0)
	}
	const shutdown = () => {
		shutdownPromise ??= stopApi()
		return shutdownPromise
	}
	process.on('SIGINT', shutdown)
	process.on('SIGTERM', shutdown)
}
