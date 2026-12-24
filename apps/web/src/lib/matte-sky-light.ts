import { ShaderChunk } from 'three'

/** The function three 0.188 added to reflect HemisphereLight and AmbientLight on standard materials. */
const SKY_REFLECTION = 'getIndirectLightRadiance'

const matte = `\n#define ${SKY_REFLECTION}( lookup, normal, roughness ) vec3( 0.0 )\n`

/**
 * Keeps the sky light diffuse only, as before three 0.188 (mrdoob/three.js#35580), which has no setting for it. The
 * added reflection is white whatever the block colour, so it pales the dark greens and browns, and no intensity or
 * exposure brings them back. Environment map and direct light reflections stay. Call it before the first render.
 */
export function keepSkyLightMatte(): void {
	if (!ShaderChunk.lights_pars_begin.endsWith(matte)) ShaderChunk.lights_pars_begin += matte
}
