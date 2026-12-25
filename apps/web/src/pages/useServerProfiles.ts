import type { ServerProfile } from '@minemories/api-contract'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiClient } from '../api-client'
import { getStackName, setStackName } from '../lib/stack-names'

/** Where a server's name was kept in this browser before it lived on the account. */
export const SERVER_NAME = '#server'

type Profiles = ReadonlyMap<string, ServerProfile>

/** A rename the account has not refused; `settled` is how many reads were sent before the account accepted it. */
type Rename = { key: string; name: string | null; settled: number }

/** The account's profiles with the renames on top, the last one typed winning. */
function withRenames(account: Profiles, renames: readonly Rename[]): Profiles {
	const shown = new Map(account)
	for (const { key, name } of renames) shown.set(key, { key, name, cover: account.get(key)?.cover ?? null })
	return shown
}

/**
 * The owner's server profiles (name, picture chosen in the viewer), read from the account. A name still kept only in
 * this browser is sent to the account once, then forgotten here, so it follows the owner to every device and shows
 * on their share links. `revision` re-reads the profiles (a gallery refresh, a picture saved elsewhere).
 */
export function useServerProfiles(keys: readonly string[], revision: unknown) {
	const [profiles, setProfiles] = useState<Profiles>(new Map())
	const [loaded, setLoaded] = useState(false)
	const keysRef = useRef(keys)
	keysRef.current = keys
	/** The last answer of the account, the renames it may not have known yet, and how many reads were sent. */
	const account = useRef<Profiles>(new Map())
	const renames = useRef<readonly Rename[]>([])
	const reads = useRef(0)
	const show = useCallback(() => setProfiles(withRenames(account.current, renames.current)), [])

	/**
	 * Shows the name at once and saves it on the account; an empty one goes back to the game's. When the account
	 * refuses, the rename is dropped (the name under it shows again) and the promise rejects.
	 */
	const rename = useCallback(
		async (key: string, name: string) => {
			const attempt: Rename = { key, name: name.trim() || null, settled: Number.POSITIVE_INFINITY }
			renames.current = [...renames.current, attempt]
			show()
			try {
				await apiClient.memories.renameServer({ key, name: attempt.name })
			} catch (error) {
				renames.current = renames.current.filter(other => other !== attempt)
				show()
				throw error
			}
			attempt.settled = reads.current
			// It replaces the older renames of this server, which must not show again once a read drops it.
			const position = renames.current.indexOf(attempt)
			renames.current = renames.current.filter((other, index) => other.key !== key || index >= position)
			setStackName(key, SERVER_NAME, '')
		},
		[show]
	)

	useEffect(() => {
		let active = true
		void revision
		reads.current += 1
		const read = reads.current
		// Started inside a promise: an older API without profiles fails here, not in the render.
		Promise.resolve()
			.then(() => apiClient.memories.serverProfiles())
			.then(list => {
				if (!active) return
				account.current = new Map(list.map(profile => [profile.key, profile]))
				// This read left after the other renames were saved: the account decides again for them.
				renames.current = renames.current.filter(({ settled }) => settled >= read)
				const newer = new Set(renames.current.map(({ key }) => key))
				show()
				setLoaded(true)
				for (const key of keysRef.current.filter(key => !newer.has(key))) {
					const local = getStackName(key, SERVER_NAME)
					if (!local) continue
					if (account.current.get(key)?.name) setStackName(key, SERVER_NAME, '')
					else
						rename(key, local).catch(() => {
							// Refused: the browser keeps the name, and the next read sends it again.
						})
				}
			})
			.catch(() => {
				// Offline or signed out: the gallery keeps the game's names and the newest images.
				if (active) setLoaded(true)
			})
		return () => {
			active = false
		}
	}, [revision, rename, show])

	return { profiles, loaded, rename }
}
