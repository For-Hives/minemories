# Vulkan renderer (Minecraft 26.4 and later)

Study of 8 December 2026. It checks what the Vulkan renderer of Minecraft Java breaks in the mod and lists the work to do.
Status: study only. No code is changed yet.

## What changes in Minecraft

- 26.2 added Vulkan as an opt-in option. 26.3 (our `fabric-mc26.3` target) ships it as "Prefer Vulkan (Experimental)"; "Default" still means OpenGL.
- 26.4 makes Vulkan the default. Since snapshot 9 (17 November 2026), "Default" tries Vulkan first and falls back to OpenGL when the GPU cannot run it. Mojang no longer calls Vulkan experimental.
- 26.4-rc-2 came out on 7 December 2026, so the release is close.
- The option is stored in `options.txt` as `preferredGraphicsBackend:default|opengl|vulkan` (enum `net.minecraft.client.PreferredGraphicsApi`).
- 26.4 adds the datafix `OptionsForceDefaultGraphicsApiFix` on that key. From its name and strings, it puts players back on `default`, so most players will run Vulkan after the update, even if they picked OpenGL in 26.3.
- The rendering layer is `com.mojang.renderpearl` (API, OpenGL backend, Vulkan backend, and a D3D12 surface for presenting on Windows). Raw OpenGL calls have nothing to act on when Vulkan runs.

Checked by reading the 26.3 and 26.4-rc-2 client JARs (bytecode, `javap`) and the 26.4 snapshot notes.

## Where the mod touches the renderer

The 1.18.2 to 1.21.11 targets use OpenGL directly (`mod/shared/common/.../CapturePixels.java`, `RenderedModelCapture.java`). Those Minecraft versions never run Vulkan, so they are not at risk.

The 26.3 port already goes through `renderpearl` instead of OpenGL (`mod/26.3/overlay/`). It is the only code that can run on Vulkan:

| Part | Renderer dependence | Risk on Vulkan |
|---|---|---|
| Block, fluid and item geometry (`BakedQuads`, `SubmitCapture`, `RenderedModelCapture`) | CPU vertex consumers, no GPU | None expected |
| Sprite pixels (`SpriteContentsAccess`, `FabricPlatform.spritePixel`) | CPU copy of the sprite (`NativeImage`) | None expected |
| Single textures without `USAGE_COPY_SRC` (end portal, small renderer textures) | Source image read again from the resource pack | None on 26.3; API removed in 26.4 (see below) |
| Renderer atlases with `USAGE_COPY_SRC` (chests, signs, shulkers, banners, entity atlases) | GPU readback (`CapturePixels.GpuSource`) | **Broken**, see below |
| Mod screens, brand icon (`VanillaGui`, `BrandIcon`) | Vanilla GUI pipelines | None expected |
| Keyboard and mouse (`InputConstants`, mixins on `KeyboardHandler`, `MouseHandler`) | SDL input, not the renderer | None |
| Flywheel (`FlywheelCaptureMixin`) | Forces the CPU path during a capture | None for the mod; Flywheel's own GPU backends are an OpenGL matter for Flywheel |

### The atlas readback reads pixels before the GPU writes them

`GpuSource.readBand` records `copyTextureToBuffer`, then maps the buffer at once. Its comment says "mapping the buffer is what waits". That holds on OpenGL only, where mapping a buffer waits for pending writes.

On Vulkan it does not hold:

- `VulkanCommandEncoder.copyTextureToBuffer` only records `vkCmdCopyImageToBuffer` into the frame's command buffer. Nothing is submitted.
- `VulkanGpuBuffer.Direct.map` calls `vmaMapMemory` and returns. It waits for no fence.

So the mod reads the buffer before the copy runs. Chest, sign and entity textures come out transparent or hold old data. The capture does not fail, so the counts in `GlbReport` stay green. This is the same symptom the 26.3 port first had on OpenGL (see [loader support](loader-support.md), "Fabric 26.3").

This already affects 26.3 players who picked "Prefer Vulkan (Experimental)". On 26.4 it affects nearly everyone.

Vanilla's own `Screenshot` shows the correct pattern: it records the copy, then reads the buffer inside `RenderSystem.queueFencedTask`, which runs once the GPU has finished.

### API changes from 26.3 to 26.4

The 26.3 overlay does not compile against 26.4-rc-2:

- `CommandEncoder.copyTextureToBuffer` loses its `Runnable` callback: `(GpuTexture, GpuBuffer, long, int, int, int, int, int)`.
- `AbstractTexture`, `DynamicTexture`, `ReloadableTexture` and `SimpleTexture` are gone. `TextureManager.getTexture` returns a `TextureHandle` (a `GpuTextureView` and a `GpuSampler`), built by `TextureProvider`s (`ExternalTextureProvider`, `CubemapTextureProvider`). `CapturePixels.imagePixels` must be rewritten.
- `net.minecraft.client.renderer.RenderPipelines` moves to `net.minecraft.client.renderer.pipeline.RenderPipelines` (`BrandIcon`, `VanillaGui`).
- `RenderPipeline`, `ShaderSource`, `VertexFormat` move from `com.mojang.renderpearl.api` to `com.mojang.blaze3d`. The mod does not import them in 26.3.
- Still there: `GpuTexture`, `GpuBuffer`, `GpuFormat`, `PrimitiveTopology`, `GpuFence.awaitCompletion`, `CommandEncoder.submit`, `RenderSystem.queueFencedTask`.

The mixin targets (`SpriteContents`, `TextureAtlas`, `Minecraft`) were not checked one by one. The first 26.4 build will show them.

### The automated tests only see OpenGL

`bun mod test` runs the game under Xvfb with Mesa llvmpipe for OpenGL (`scripts/mod/headless/plan.mjs`). With no Vulkan driver, 26.4 falls back to OpenGL. Every test would pass on OpenGL while players run Vulkan.

Mesa also ships a software Vulkan driver (lavapipe, Debian package `mesa-vulkan-drivers`). Whether 26.4 accepts it is untested: it needs Vulkan 1.2 or 1.3 depending on the source, plus dynamic rendering and push descriptors.

## Work to do

In order. Each step is a GitHub issue to open.

1. **Fix the atlas readback on 26.3.** Make `GpuSource` correct on both backends: record the copy, then read the band once the GPU is done (`RenderSystem.queueFencedTask`, like vanilla's `Screenshot`), and let the capture pump wait for it over the next frames. A blocking `encoder.submit()` plus `createFence().awaitCompletion(...)` is simpler but stalls the frame; measure it before choosing it. Remove the "mapping waits" comment.
2. **Test the pixels, not only the counts.** In the 26.x game test, check that the chest material has mostly opaque, non-black pixels. Today only a person reading the GLB textures sees this bug.
3. **Run the 26.x game tests on both backends.** Write `preferredGraphicsBackend:vulkan` or `:opengl` into the test profile's `options.txt`, install lavapipe on the VPS builder, and fail the run when the game reports a backend other than the one asked. If lavapipe is refused, run the Vulkan pass on the owner's machine (`bun mod test --local`) before each 26.x release.
4. **Add a `fabric-mc26.4` target.** New Gradle root `mod/26.4/` from `mod/26.3/`, with the API changes above in `adapt.gradle` and `overlay/`. Rewrite `imagePixels` on `TextureHandle` and the texture providers. Start disabled in `mod/targets.json`, as usual.
5. **Validate in game on a real GPU, Vulkan and OpenGL.** Chest, sign, banner, shulker, tinted glass, end portal, a modded block. Open the GLB in Blender. Then set `validatedInGame`.
6. **Put the backend in diagnostics.** Add the active backend (`vulkan` or `opengl`, from the GPU device) to the sanitized diagnostic report, so a texture bug report says which renderer ran. Only the backend name: no GPU model or driver string.
7. **Watch the modpack renderers.** Sodium, Iris and Flywheel must each move to 26.4 on their side. Repeat the checks of [modpack renderer validation](modpack-renderer-validation.md) once they ship 26.4 builds.
8. **Update the docs.** [Loader support](loader-support.md) (26.4 section, the backend each test ran on) and this page.

NeoForge and Forge have no 26.x target yet. When they get one, steps 1 to 5 apply to them too.

## Sources

- [Java Edition 26.4 Snapshot 1](https://minecraft.wiki/w/Java_Edition_26.4_Snapshot_1) (Vulkan becomes the default).
- [Minecraft 26.4 Snapshot 9](https://endgametools.com/en/minecraft/news/minecraft-26-4-snapshot-9) (Vulkan first with OpenGL fallback, no longer experimental).
- Minecraft client JARs 26.3 and 26.4-rc-2 from Mojang's version manifest, read with `javap`.
