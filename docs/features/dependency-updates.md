# Dependency updates and lookups

Renovate uses `renovate.json`. Bun dependencies, Gradle tooling, CI actions and images keep the recommended preset. PR #113 updates the Architectury Loom remapping tool from 1.17.487 to 1.17.493; this change is not native validation of a new loader.

Since December 2026, patches and minors of the npm packages and CI actions merge on their own once every gate is green. A minor of a 0.x package, a Bun update, a major, Better Auth, Polar, three, the AWS SDK, the Gradle tooling and the Garage image wait for a person.

Renovate does not read `bun.lock`: it only compares the ranges written in each `package.json` with the registry. A `^` range that already allows the new version looked up to date while the lockfile stayed behind, so Bun dependencies use `rangeStrategy: "bump"`: every update raises the range and the lockfile together. Packages that only appear in the lockfile (transitive ones) are moved by the weekly refresh of `bun.lock` (`lockFileMaintenance`, all Monday), merged on its own once every gate is green. `bun audit` reports their known flaws on `main` only: a flaw published in the morning turns `main` red without blocking the pull requests that may fix it.

This refresh moves everything a range allows, so the packages that wait for a person (Better Auth, Polar, three, the AWS SDK) are written at an exact version in `package.json`.

The one day delay is written twice, because two programs choose versions. `minimumReleaseAge` in `renovate.json` decides which update Renovate proposes. Renovate then runs a plain `bun install`, and Bun picks the newest version the range allows, for the package itself and for everything it depends on: a proposal of `^11.28.0` could lock an 11.29.0 published an hour before. `minimumReleaseAge` in the root `bunfig.toml` (86400 seconds) makes Bun wait one day too. Keep both values equal. The delay only applies when Bun picks a version: `bun install --frozen-lockfile`, in CI and in production, still installs what `bun.lock` says. `apps/api/bunfig.toml` only configures the API tests.

The cost: a security fix published less than one day ago waits as well. Renovate still opens its pull request without delay (`vulnerabilityAlerts`), but Bun refuses to lock the new version, so the lockfile is not updated and CI stays red. If a fix cannot wait, a person reads the release and adds the exact version to `bunfig.toml`, then removes the line once the day has passed:

```toml
minimumReleaseAgeExcludes = ["package@1.2.3"]
```

A package released together with others (`@sentry/*`, `@orpc/*`) needs one entry for each of them; the error of `bun install` names the ones still blocked.

The four lookup failures reported in #4 came from runtime dependencies resolved as if they all lived on Maven Central:

- `com.mojang:minecraft` now uses the official Mojang manifest, turned into stable release versions by the Renovate custom datasource.
- Fabric Loader and Fabric API explicitly use `https://maven.fabricmc.net/`.
- Forge explicitly uses `https://maven.minecraftforge.net/`.

Runtime versions are constrained to the matrix actually validated in `mod/targets.json`. They are still looked up: no dependency is ignored and warnings are not hidden. Changing Minecraft, Fabric Loader/API or Forge requires an explicit change to the matrix, the matching constraints and the in-game scenarios before claiming the new compatibility. Build tools remain eligible for ordinary Renovate updates.

`dependencyDashboardAutoclose` lets the bot close its dashboard when no updates remain. The dashboard must not be closed manually to hide a lookup error; the next hosted run must confirm the warnings are gone.

## Local validation

The official validator `renovate-config-validator --strict renovate.json` and an official Renovate run with `--platform=local --dry-run=lookup` check extraction from the real Gradle files and the lookups, without writing to GitHub or changing dependencies. Renovate 44.164.10 expects Node 24; Node 26 can perform the lookups but returns an environment error, so it does not count as a successful run. Use Node 24.15+ for this validation.

Private validation logs are not committed. The hosted run, the remapping CI and the repository tests complete this check; a new JAR version is not announced as validated in game on this basis alone.

References: [custom datasources](https://docs.renovatebot.com/modules/datasource/custom/), [Maven](https://docs.renovatebot.com/modules/datasource/maven/), [dashboard autoclose](https://docs.renovatebot.com/configuration-options/#dependencydashboardautoclose).
