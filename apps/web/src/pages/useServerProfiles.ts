import type { ServerProfile } from '@minemories/api-contract'
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiClient } from '../api-client'
import { getStackName, setStackName } from '../lib/stack-names'

/** Where a server's name was kept in this browser before it lived on the account. */
export const SERVER_NAME = '#server'

type Profiles = ReadonlyMap<string, ServerProfile>

/** The account's profiles, except the names in `newer`: the account may have answered before it knew those. */
function keepNewerNames(account: Profiles, shown: Profiles, newer: ReadonlySet<string>): Profiles {
	const merged = new Map(account)
	for (const key of newer) {
		merged.set(key, { key, name: shown.get(key)?.name ?? null, cover: account.get(key)?.cover ?? null })
	}
	return merged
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
	const profilesRef = useRef(profiles)
	profilesRef.current = profiles
	/** How many reads were sent, and for each server its last rename with the reads sent before it was `settled`. */
	const reads = useRef(0)
	const renames = useRef(new Map<string, { settled: number }>())

	/**
	 * Shows the name at once and saves it on the account; an empty one goes back to the game's. When the account
	 * refuses, the previous name comes back (unless a newer one was typed since) and the promise rejects.
	 */
	const rename = useCallback(async (key: string, name: string) => {
		const next = name.trim() || null
		const previous = profilesRef.current.get(key)?.name ?? null
		const put = (value: string | null) =>
			setProfiles(current => {
				const copy = new Map(current)
				copy.set(key, { key, name: value, cover: current.get(key)?.cover ?? null })
				return copy
			})
		const attempt = { settled: Number.POSITIVE_INFINITY }
		renames.current.set(key, attempt)
		put(next)
		try {
			await apiClient.memories.renameServer({ key, name: next })
			setStackName(key, SERVER_NAME, '')
		} catch (error) {
			if (renames.current.get(key) === attempt) put(previous)
			throw error
		} finally {
			attempt.settled = reads.current
		}
	}, [])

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
				const newer = new Set([...renames.current].filter(([, { settled }]) => settled >= read).map(([key]) => key))
				const account = new Map(list.map(profile => [profile.key, profile]))
				setProfiles(shown => keepNewerNames(account, shown, newer))
				setLoaded(true)
				for (const key of keysRef.current.filter(key => !newer.has(key))) {
					const local = getStackName(key, SERVER_NAME)
					if (!local) continue
					if (account.get(key)?.name) setStackName(key, SERVER_NAME, '')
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
	}, [revision, rename])

	return { profiles, loaded, rename }
}
