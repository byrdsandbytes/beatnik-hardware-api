# CamillaDSP v4: Updating and Migration Concept

Status: implemented, not yet released · Target: CamillaDSP v4.1.3 (latest stable, April 2026) · Devices: 64-bit only (`arm64`)

## Goal

Move all Beatnik devices from CamillaDSP v2.0.3 to v4, and keep CamillaDSP updatable from then on, without leaving a device silent because its binary and its configs don't match.

## Current state

- **Binary:** the OS image pipeline (`install_camilladsp_runtime`) downloads `v2.0.3/camilladsp-linux-aarch64.tar.gz` and extracts it to `/usr/local/bin/camilladsp`. Nothing updates it afterwards. `GET /api/update/versions` reports it with `updatable: false`.
- **Services and configs:** both come with this package. `camilladsp.service` (port 1234) and `camilladsp-preamp.service` (port 1235) run `/usr/local/bin/camilladsp`. On startup the API copies the bundled configs to `/var/lib/beatnik-hardware-api/camilladsp`. Existing files there are never overwritten, so user edits survive.
- **Config format:** all 32 bundled configs are in the v2 format.
- **Code:** `src/types/hats.ts` writes v2 sample format names into the active config.
- **Controller** ([beatnik-controller](https://github.com/byrdsandbytes/beatnik-controller), checked at `6ea9808`, 9 December 2026): it fetches the config with `GetConfigJson`, changes filter and processor parameters only, and sends the same object back with `SetConfigJson`. It never builds pipeline steps or `devices` sections itself, so it passes through whichever format the device uses.

## What breaks between v2 and v4

Checked against the upstream changelog and the v4.1.3 config parser (`src/config/mod.rs`). Both the pipeline steps and the sample format enum reject unknown values, so v4 refuses to start with our current configs.

| Change | Since | What it affects here |
|---|---|---|
| Filter pipeline steps take `channels: [0]` instead of `channel: 0`. A missing `channels` means all channels | v3.0.0 | 72 steps in 30 of the 32 bundled configs, every user-edited config on devices. The controller only round-trips this field; its TypeScript type (`Pipeline.channel?`) is stale but harmless |
| Sample formats renamed: `S16LE` → `S16_LE`, `S24LE3` → `S24_3_LE`, `S24LE` → `S24_4_RJ_LE`, `S32LE` → `S32_LE`, `FLOAT32LE` → `F32_LE`, `FLOAT64LE` → `F64_LE`. No aliases are kept | v4.0.0 | 64 occurrences in the bundled configs, every HAT in `src/types/hats.ts`. The controller's `hat.constant.ts` only displays the format in the soundcard picker |
| A Filter step may not list a channel twice (`channels: [0, 0]`). The changelog calls this a mixer rule, but the v4.1.3 validation applies it to Filter steps | v4.0.0 | Nothing: the migration only creates single-channel lists |
| Capture type `File` renamed to `RawFile` | v3.0.0 | Nothing: we only use `File` for playback (the preamp writes to `/tmp/snap-line-in`), and playback `File` is unchanged |
| Websocket API | v3/v4 | Additions only (`PatchConfig`, `GetFaders`, …). No commands were removed. All 15 commands the controller uses exist in v4 unchanged. The Compressor parameters it edits are unchanged too |

The remaining keys we use (`Synchronous` resampler, `capture_samplerate`, `enable_rate_adjust`, `target_level`, `Compressor`, `Limiter`, `HighpassFO`, `LinkwitzRiley*`, `Conv`) still exist in v4. I haven't checked every field rename. That's why the migration below validates every config with the v4 binary (`camilladsp --check`) instead of relying on this table alone.

## Principles

1. **Each API release pins one tested CamillaDSP version.** Devices never follow upstream "latest", so a new major version (v5 is in beta) only arrives through a deliberate release.
2. **Binary and configs change together,** in one install step.
3. **No silent device.** Every config is validated with the new binary before that binary is switched on.
4. **Role-aware.** The preamp is only enabled and restarted on servers (`snapserver` enabled). This matches the existing post-install script and `/api/snapcast/enable|disable`.

## Design

### 1. Ship the binary in the API package

The release workflow downloads the pinned upstream tarball (`camilladsp-linux-aarch64.tar.gz`) and puts the binary into the Debian package at `/opt/beatnik-hardware-api/bin/camilladsp`. Only 64-bit devices are supported, so the package becomes `beatnik-hardware-api_<version>_arm64.deb` instead of `_all.deb`.

- **Updating CamillaDSP means updating the API.** `POST /api/update/api` and apt do it, with no separate updater, download logic or rollback code in the API. `UpdateService.getLatestDeb` already selects `_${arch}.deb` assets, so devices on `_all.deb` releases pick up the `_arm64.deb` without changes.
- **Other architectures:** apt refuses to install an `arm64` package on a 32-bit device, so an unsupported device can't end up with a broken install.
- **Works offline at install time**, and the image build stays reproducible.
- **The unit files point at the new path.** The package doesn't own `/usr/local/bin`, and the old v2 binary stays there untouched as a manual fallback.
- **Single source of truth:** a `CAMILLADSP_VERSION` file in this repo, read by the release workflow.
- **Image pipeline:** `install_camilladsp_runtime` drops the download and `tar` lines and keeps only the `snd-aloop` and Snapclient routing.

Alternative considered: keep `/usr/local/bin` and add a `camilladsp` target to `POST /api/update` that downloads and swaps the binary. This was rejected because the binary and configs could then drift apart, and it needs its own download, swap and rollback code.

### 2. Migrate the bundled configs in the repo

A one-off commit converts all configs in `camilladsp/` to the v4 format. New devices and newly seeded files are then v4 from the start. A CI step runs `camilladsp --check` with the pinned amd64 binary on every bundled config, so a broken config can't be released.

### 3. Migrate the configs on the device

The configs in `/var/lib/beatnik-hardware-api/camilladsp/{configs,preamp}` may have been edited by users, so they need migrating in place. A CLI shipped in the package (`dist/migrate-camilla.js`) does this. `postinst` runs it **before** restarting the CamillaDSP services:

1. If `<CAMILLA_HOME>/migration-report.json` exists, stop. This makes repeated installs safe (`--force` runs it again). Then copy missing bundled files into place, like the API does on start, because configs refer to the coefficient files.
2. Copy both folders to `<CAMILLA_HOME>/backup-v2-<timestamp>/`.
3. For each `.yml`/`.yaml` file (not the `client_config.yml` symlinks):
   - Rewrite the text so comments are kept: `format:` values by the mapping table above, and `channel: N` → `channels: [N]` only inside `type: Filter` pipeline steps. Mixer sources still use `channel:`. The parser finds the steps, and the edit is applied line by line.
   - Run `/opt/beatnik-hardware-api/bin/camilladsp --check <file>`.
   - If the check passes, write the file. If it fails, keep the original and record the file and the error in `<CAMILLA_HOME>/migration-report.json`.
4. If the **active** config (target of `client_config.yml`) failed, point the symlink at the bundled default for the device's HAT, using the existing HAT apply logic, and record that in the report.
5. Write `migration-report.json`.

`GET /api/status` (or the camilla routes) exposes the migration report, so the controller can tell the user which of their configs need attention.

### 4. API code

- `src/types/hats.ts`: switch to the v4 format names.
- `src/services/camilla.service.ts`: validate configs with `--check` before activating them (`PUT …/configs/default`) and before applying a HAT. A bad config is then rejected with `400` instead of crash-looping the service.
- `GET /api/update/versions`: `camilladsp` stays `updatable: false`, because it now updates together with `api`. A `bundledWith: 'api'` field could make that explicit to the controller.

### 5. Controller

No change is needed for the migration. Because the controller round-trips the device's own config, one controller works with v2 and v4 devices at the same time during rollout. Cleanup, at any time:

- `Pipeline` model: add `channels?: number[]` next to `channel?`.
- `hat.constant.ts`: show the v4 format names, to match what the device config says.
- Optional: show the migration report, so users see which of their own configs need attention.

## Implementation notes

- The text migration is in `src/services/camilla-migration.ts`. The CLI is `dist/migrate-camilla.js` (`device` for the device, `files` for the bundled configs). `scripts/fetch-camilladsp.sh` and `scripts/check-camilla-configs.sh` cover downloading and validating.
- Testing on Linux containers with the real v4.1.3 binary found that `stereo-pioneer_cs-e500.yaml` was already invalid under v2.0.3: its pipeline steps were wrapped in `parameters:`. It is fixed in the bundle. A device keeps its own copy, because bundled files never overwrite existing ones, so the migration report lists that copy as failed.

## Rollout

1. **API release with v4:** architecture-specific debs with the bundled v4.1.3 binary, migrated bundled configs, the on-device migration in `postinst`, the `hats.ts` change and `--check` validation.
2. **Image pipeline:** remove the CamillaDSP download. New images get v4 through the API package.
3. **Controller cleanup** (any time): model types, format names, migration report.
4. **Later cleanup:** remove `/usr/local/bin/camilladsp` from devices once v4 has proven stable.

## Rollback

- Install the previous API `.deb`. Its unit files point back at `/usr/local/bin/camilladsp` (v2).
- Restore the configs from `backup-v2-<timestamp>/` and delete `migration-report.json`. The migration writes a `restore.sh` into the backup folder that does both. It lives on the device rather than in the package, so it's still there after a downgrade.

## Testing

- **CI:** `--check` on all bundled configs, plus unit tests of the migration on v2 fixtures (comments kept, mixer `channel:` left unchanged, already-migrated files unchanged).
- **On devices:** one per format class: an `S32_LE` HAT (e.g. HiFiBerry DAC+), an `S24_3_LE` HAT and an `S16_LE` USB DAC. Plus one server with the preamp (line-in to Snapserver) and one client. For each: update from the current release, check audio, controller volume and EQ edits, and a reboot.
- **Upgrade path with an edited config** that v4 rejects: the report lists it, the active config falls back, and audio keeps playing.

## Decisions

- **64-bit only.** Only `arm64` packages are built.
- **v4.1.3 now.** v5.0.0 is in beta (beta.3, 7 December 2026). With this design, a later v4 → v5 step is a normal release: bump `CAMILLADSP_VERSION`, and add a migration if the format changes again.
- **Controller:** works unchanged with v2 and v4 devices (see section 5).

## Open questions

1. **Threaded ALSA backend** (experimental in v4.1): leave it off for now and evaluate separately.
