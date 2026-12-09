# In-game screenshots for the installation guide

| File                    | Shown on                                    | What it shows                                                                      |
| ----------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------- |
| `guide-minemories-menu` | `/installation`, "Check that it works" step | Minemories menu opened with M: code field, Connect, "Take a memory", "My memories" |
| `guide-export-command`  | nowhere since 10 November 2026              | Chat with `/minemories export 16` typed, not yet sent. Kept for the Blender guide. |

These are real game screenshots, taken by the Fabric 1.21.11 client test (`mod/1.21.11/fabric/src/gametest/java/dev/minemories/gametest/GuideScreenshotsGameTest.java`), in English, 1280 × 720, GUI scale 2 (the command is cropped to the chat line). Without a file, the page shows nothing in that spot.

## When to retake them

**Whenever one of these changes**, in the same PR:

- the menu opened with M (`SimpleHubScreen`: buttons, labels, layout) or its default key;
- the `/minemories export` syntax.

The pause menu has had no Minemories button since 8 November 2026 (it is an icon in Options, `ClientRuntime.addOptionsButton`); its old screenshot was removed on 9 December 2026. No screenshot shows the Options icon yet: add one to the test and this table if the guide ever points at it.

Also update the page text (`CheckStep` in `apps/web/src/pages/InstallationSteps.tsx`, `GameScreenshot.tsx`) if it describes the position or label.

## How

```bash
bun mod test fabric-mc1.21.11
```

The test writes the PNGs (prefixed with a number) to `mod/1.21.11/fabric/build/run/clientGameTest/screenshots/`. Convert them to WebP with the exact names above:

```bash
shots=mod/1.21.11/fabric/build/run/clientGameTest/screenshots
out=apps/web/src/assets/tutorial/game
cwebp -quiet -q 90 "$(ls -t $shots/*guide-minemories-menu.png | head -1)" -o "$out/guide-minemories-menu.webp"
# The chat line alone (bottom left), otherwise the command is unreadable on a phone.
cwebp -quiet -q 90 -crop 0 662 460 58 "$(ls -t $shots/*guide-export-command.png | head -1)" -o "$out/guide-export-command.webp"
```

Then check the image on `/installation` (size, readability at 390 px wide). Never replace these screenshots with generated or retouched images.
