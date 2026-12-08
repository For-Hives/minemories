export type FrameStatus = 'waiting' | 'loading' | 'ready' | 'archived' | 'failed' | 'skipped'

export interface LoadBudget {
	maxFrames: number
	maxBytes: number
}

export const DEFAULT_WORLD_BUDGET: LoadBudget = { maxFrames: 256, maxBytes: 768 * 1024 * 1024 }

/** Keeps the most recent captures that fit the budget: the present state of the world matters most. */
export function plannedFrames(sizes: readonly number[], budget: LoadBudget = DEFAULT_WORLD_BUDGET): boolean[] {
	const planned = sizes.map(() => false)
	let frames = 0,
		bytes = 0
	for (let position = sizes.length - 1; position >= 0; position--) {
		const size = sizes[position] as number
		if (frames >= budget.maxFrames || bytes + size > budget.maxBytes) break
		planned[position] = true
		frames++
		bytes += size
	}
	return planned
}

export class RestorationNeeded extends Error {}

export interface WorldLoaderOptions<F> {
	/** The capture the viewer opens on: loaded before any other, so it is on screen as soon as it is ready. */
	first?: number
	download(frame: F, signal: AbortSignal): Promise<File>
	attach(frame: F, position: number, file: File, signal: AbortSignal): Promise<void>
	onStatus(position: number, status: FrameStatus): void
}

/**
 * Loads one capture at a time: download, attach, then the next. The capture the viewer opens on goes first, the
 * others follow oldest first. Several downloads at once made every capture slow and many of them fail, and
 * nothing showed until a whole batch had arrived. Cancellation stops the pending download and attachment.
 */
export class WorldLoader<F> {
	private readonly controller = new AbortController()
	private readonly queue: number[] = []
	private busy = false

	constructor(
		private readonly frames: readonly F[],
		planned: readonly boolean[],
		private readonly options: WorldLoaderOptions<F>
	) {
		const first = options.first
		if (first !== undefined && planned[first]) this.queue.push(first)
		for (const [position, wanted] of planned.entries()) {
			if (wanted && position !== first) this.queue.push(position)
			options.onStatus(position, wanted ? 'waiting' : 'skipped')
		}
	}

	start(): void {
		if (this.busy || this.queue.length === 0 || this.controller.signal.aborted) return
		this.run(this.queue.shift() as number)
	}

	retry(position: number): void {
		if (this.controller.signal.aborted || !this.frames[position]) return
		this.options.onStatus(position, 'waiting')
		this.queue.unshift(position)
		this.start()
	}

	dispose(): void {
		this.controller.abort()
		this.queue.length = 0
	}

	private run(position: number): void {
		const signal = this.controller.signal,
			frame = this.frames[position] as F
		this.busy = true
		this.options.onStatus(position, 'loading')
		void this.options
			.download(frame, signal)
			.then(file => {
				signal.throwIfAborted()
				return this.options.attach(frame, position, file, signal)
			})
			.then(
				() => this.report(position, 'ready'),
				error => this.report(position, error instanceof RestorationNeeded ? 'archived' : 'failed')
			)
			.finally(() => {
				this.busy = false
				this.start()
			})
	}

	private report(position: number, status: FrameStatus): void {
		if (!this.controller.signal.aborted) this.options.onStatus(position, status)
	}
}
