// A report with a frame outside the API's namespaces is refused whole (HTTP 400) and the mod drops it:
// the namespaces the mod keeps (DiagnosticReport.java) must be the ones the contract accepts.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))

test("the mod's safe stack namespaces are the ones the API accepts", async () => {
	const java = await readFile(
		join(root, 'mod/shared/common/src/main/java/dev/minemories/client/DiagnosticReport.java'),
		'utf8'
	)
	const list = /SAFE_NAMESPACES =\s*List\.of\(([^)]*)\)/.exec(java)
	assert.ok(list, 'SAFE_NAMESPACES not found')
	const mod = [...list[1].matchAll(/"([a-z.]+)\."/g)].map(match => match[1]).sort()

	const contract = await readFile(join(root, 'packages/api-contract/src/diagnostics.ts'), 'utf8')
	const pattern = /const javaClass =\s*\/\^\(\?:([^)]*)\)/.exec(contract)
	assert.ok(pattern, 'javaClass not found')
	const api = pattern[1]
		.split('|')
		.map(namespace => namespace.replaceAll('\\.', '.'))
		.sort()

	assert.ok(mod.length >= 10)
	assert.deepEqual(mod, api)
})
