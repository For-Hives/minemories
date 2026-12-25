import { validGeometry } from './glb-geometry'
import { validImageCosts } from './glb-images'
import { geometrySizeRefusal, type JsonObject, objects } from './glb-layout'
import { GLB_VALUE_WINDOW_BYTES, type GlbBufferReader, validAccessorValues } from './glb-values'

export const MAX_GLB_JSON_BYTES = 4 * 1024 * 1024
const JSON_CHUNK = 0x4e4f534a
const BIN_CHUNK = 0x004e4942
const BUFFER_DATA_URI = /^data:application\/(octet-stream|gltf-buffer);base64,[A-Za-z0-9+/]*={0,2}$/i
const IMAGE_DATA_URI = /^data:image\/(png|jpeg|webp|avif|ktx2)(;[^,\s]*)?,[^\s]*$/i
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/avif', 'image/ktx2'])

export function glbJsonLength(header: Uint8Array, size: number): number | null {
	if (header.byteLength < 20 || size < 20 || size % 4 !== 0) return null
	const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
	if (
		view.getUint32(0, true) !== 0x46546c67 ||
		view.getUint32(4, true) !== 2 ||
		view.getUint32(8, true) !== size ||
		view.getUint32(16, true) !== JSON_CHUNK
	)
		return null
	const length = view.getUint32(12, true)
	if (length === 0 || length % 4 !== 0 || length > MAX_GLB_JSON_BYTES || length > size - 20) return null
	return length
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function embeddedBuffers(value: unknown, binaryLength: number | null): boolean {
	if (value === undefined) return true
	if (!Array.isArray(value)) return false
	return value.every((resource, index) => {
		if (!record(resource)) return false
		const length = resource.byteLength
		if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1) return false
		if (resource.uri !== undefined)
			return (
				typeof resource.uri === 'string' &&
				BUFFER_DATA_URI.test(resource.uri) &&
				bufferDataLength(resource.uri) === length
			)
		return index === 0 && binaryLength !== null && binaryLength >= length && binaryLength <= length + 3
	})
}

function bufferDataLength(uri: string): number {
	const bytes = uri.slice(uri.indexOf(',') + 1)
	if (bytes.length % 4 === 1 || (bytes.endsWith('=') && bytes.length % 4 !== 0)) return -1
	let padding = 0
	if (bytes.endsWith('==')) padding = 2
	else if (bytes.endsWith('=')) padding = 1
	return Math.floor((bytes.length * 3) / 4) - padding
}

function embeddedImages(value: unknown): boolean {
	if (value === undefined) return true
	if (!Array.isArray(value)) return false
	return value.every(resource => {
		if (!record(resource)) return false
		if (
			resource.mimeType !== undefined &&
			(typeof resource.mimeType !== 'string' || !IMAGE_MIME_TYPES.has(resource.mimeType.toLowerCase()))
		)
			return false
		if (resource.uri === undefined) {
			return (
				typeof resource.bufferView === 'number' &&
				Number.isSafeInteger(resource.bufferView) &&
				resource.bufferView >= 0 &&
				typeof resource.mimeType === 'string'
			)
		}
		return resource.bufferView === undefined && typeof resource.uri === 'string' && IMAGE_DATA_URI.test(resource.uri)
	})
}

/**
 * Why a GLB is refused, as a fixed code. One code per check so a refusal can be explained without the
 * file: the API answers it and the diagnostics record it.
 */
export type GlbRefusal =
	| 'glb_json'
	| 'glb_buffers'
	| 'glb_images'
	| 'glb_geometry'
	| 'glb_geometry_bytes'
	| 'glb_accessor_elements'
	| 'glb_image_cost'
	| 'glb_accessor_values'

function parsedDocument(json: Uint8Array): JsonObject | null {
	try {
		const document: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json))
		return record(document) && record(document.asset) && document.asset.version === '2.0' ? document : null
	} catch {
		return null
	}
}

function documentRefusal(document: JsonObject, binaryLength: number | null): GlbRefusal | null {
	try {
		if (!embeddedBuffers(document.buffers, binaryLength)) return 'glb_buffers'
		if (!embeddedImages(document.images)) return 'glb_images'
		return validGeometry(document) ? null : (geometrySizeRefusal(document) ?? 'glb_geometry')
	} catch {
		return 'glb_geometry'
	}
}

export function embeddedGltfJson(json: Uint8Array, binaryLength: number | null = null): boolean {
	const document = parsedDocument(json)
	return document !== null && documentRefusal(document, binaryLength) === null
}

function bufferReader(document: JsonObject, binary: GlbBufferReader): GlbBufferReader {
	const buffers = objects(document.buffers) ?? []
	const decoded = new Map<number, Uint8Array>()
	let readBytes = 0
	return async (index, offset, length) => {
		const buffer = buffers[index]
		if (!buffer || length > GLB_VALUE_WINDOW_BYTES || offset + length > (buffer.byteLength as number)) return null
		readBytes += length
		if (readBytes >= 256 * 1024) {
			readBytes = 0
			// Let loading feedback render for both BIN and inline geometry.
			await new Promise<void>(resolve => setTimeout(resolve, 0))
		}
		if (buffer.uri === undefined) return await binary(index, offset, length)
		let bytes = decoded.get(index)
		if (!bytes) {
			const uri = buffer.uri as string
			bytes = Uint8Array.from(atob(uri.slice(uri.indexOf(',') + 1)), character => character.charCodeAt(0))
			decoded.set(index, bytes)
		}
		return bytes.subarray(offset, offset + length)
	}
}

/** The first check an embedded glTF fails, or `null`: image headers and accessor bytes go through bounded reads. */
export async function embeddedGltfRefusal(
	json: Uint8Array,
	binaryLength: number | null,
	read: GlbBufferReader
): Promise<GlbRefusal | null> {
	const document = parsedDocument(json)
	if (document === null) return 'glb_json'
	const refusal = documentRefusal(document, binaryLength)
	if (refusal) return refusal
	const buffers = bufferReader(document, read)
	if (!(await validImageCosts(document, buffers))) return 'glb_image_cost'
	return (await validAccessorValues(document, buffers)) ? null : 'glb_accessor_values'
}

export async function validEmbeddedGltfValues(
	json: Uint8Array,
	binaryLength: number | null,
	read: GlbBufferReader
): Promise<boolean> {
	return (await embeddedGltfRefusal(json, binaryLength, read)) === null
}

export function glbChunk(
	header: Uint8Array,
	index: number,
	remaining: number
): { length: number; binary: boolean } | null {
	if (index >= 64 || header.byteLength < 8 || remaining < 8) return null
	const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
	const length = view.getUint32(0, true)
	const type = view.getUint32(4, true)
	if (length % 4 !== 0 || length > remaining - 8 || type === JSON_CHUNK || (type === BIN_CHUNK && index !== 0))
		return null
	return { length, binary: type === BIN_CHUNK }
}

function glbContents(
	contents: Uint8Array
): { json: Uint8Array; binaryLength: number | null; binaryOffset: number } | null {
	const jsonLength = glbJsonLength(contents, contents.byteLength)
	if (jsonLength === null) return null
	let offset = 20 + jsonLength
	let index = 0
	let binaryLength: number | null = null
	let binaryOffset = 0
	while (offset < contents.byteLength) {
		const chunk = glbChunk(contents.subarray(offset, offset + 8), index++, contents.byteLength - offset)
		if (chunk === null) return null
		if (chunk.binary) {
			binaryLength = chunk.length
			binaryOffset = offset + 8
		}
		offset += 8 + chunk.length
	}
	return { json: contents.subarray(20, 20 + jsonLength), binaryLength, binaryOffset }
}

export function isSelfContainedGlb(contents: Uint8Array): boolean {
	const parsed = glbContents(contents)
	return parsed !== null && embeddedGltfJson(parsed.json, parsed.binaryLength)
}

export async function validateSelfContainedGlb(contents: Uint8Array): Promise<boolean> {
	const parsed = glbContents(contents)
	if (!parsed) return false
	return await validEmbeddedGltfValues(parsed.json, parsed.binaryLength, async (_buffer, offset, length) => {
		return await Promise.resolve(contents.subarray(parsed.binaryOffset + offset, parsed.binaryOffset + offset + length))
	})
}
