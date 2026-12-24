import { ShaderChunk } from 'three'
import { expect, test } from 'vitest'
import { keepSkyLightMatte } from './matte-sky-light'

test('three still reads the sky reflection through the function that is switched off', () => {
	expect(ShaderChunk.lights_pars_begin).toContain('vec3 getIndirectLightRadiance( const in vec3 lookupVec,')
	expect(ShaderChunk.lights_fragment_begin).toContain('vec3 radiance = getIndirectLightRadiance( ')
})

test('switches the sky reflection off once, after its definition', () => {
	const before = ShaderChunk.lights_pars_begin
	keepSkyLightMatte()
	keepSkyLightMatte()
	expect(ShaderChunk.lights_pars_begin).toBe(
		`${before}\n#define getIndirectLightRadiance( lookup, normal, roughness ) vec3( 0.0 )\n`
	)
})
