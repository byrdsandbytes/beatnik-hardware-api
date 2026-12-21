# beatnik-hardware-api

Microservice for managing audio hardware, Snapcast, and system settings on a Raspberry Pi for the Beatnik Audio System.

- **Hardware:** Detects and configures Audio HATs (e.g. HiFiBerry) by writing `/boot/firmware/config.txt` and the active CamillaDSP config.
- **Snapcast:** Enable/disable/restart the Snapserver and Snapclient.
- **System:** Query system info and trigger reboots.

## Installation

See the [Installation & Updating Guide](docs/INSTALL.md) for setup, updates, and systemd configuration. To remove the service, see the [Uninstall Guide](docs/UNINSTALL.md). Prefer `apt`? See the Debian package guides: [Install](docs/INSTALL_DEB.md), [Update](docs/UPDATING_DEB.md), [Uninstall](docs/UNINSTALL_DEB.md). Developers: see [Build from Source](docs/BUILD_FROM_SOURCE.md).

## API

Base URL: `http://localhost:4410`

### Ports

| Port | Status |
|---|---|
| `4410` | Current port. Advertised via mDNS (`_beatnik._tcp`). Override with the `PORT` env var |
| `3000` | **Deprecated** since 0.9.0, removed in the first release after **2027-12-31**. Serves the same API; responses carry `Deprecation` and `Sunset` headers and the first request per client is logged as a warning. Override with the `LEGACY_PORT` env var, `LEGACY_PORT=0` disables it |

Clients should use the port from the mDNS record and fall back to `4410`.

### Hardware (`/api/hardware`)
| Method | Path | Description |
|---|---|---|
| GET | `/status` | Current & detected HAT, active CamillaDSP config |
| GET | `/hats` | List supported HATs |
| POST | `/apply` | Apply a HAT: `{ "hatId": "hifiberry-amp" }` |
| GET | `/camilla/configs` | List CamillaDSP config files (bundled defaults in [camilladsp/](camilladsp), copied to `/var/lib/beatnik-hardware-api/camilladsp` on start) |
| GET | `/camilla/configs/default` | Get the active CamillaDSP config |
| PUT | `/camilla/configs/default` | Set the active config: `{ "fileName": "..." }` |
| GET | `/camilla/preamp/configs` | List preamp CamillaDSP config files (`/var/lib/beatnik-hardware-api/camilladsp/preamp`) |
| GET | `/camilla/preamp/configs/default` | Get the active preamp config |
| PUT | `/camilla/preamp/configs/default` | Set the active preamp config and restart the preamp service: `{ "fileName": "vinyl-riaa-static-48k.yml" }` |
| POST | `/reboot` | Reboot the Pi |

`/status` also returns `preampConfigFile` (`null` if no preamp instance is set up) and `camillaMigration`, the result of the CamillaDSP v4 config migration (`null` if it has not run; see [INSTALL_DEB.md](docs/INSTALL_DEB.md#what-the-package-installs)). Setting a config and applying a HAT validate the config with `camilladsp --check` first and fail with `400`/`500` and the reason if CamillaDSP rejects it. The preamp instance works like the main one: the active config is the symlink `client_config.yml` in its config folder, which the preamp service must use as its config file. HAT settings are not applied to it.

### System (`/api/system`)
| Method | Path | Description |
|---|---|---|
| GET | `/info` | System information, including `versions[]` (same as `GET /api/update/versions`) |
| POST | `/reboot` | Reboot the Pi |

See `examples/system.service.ts` for an Angular client.

### Snapcast (`/api/snapcast`)
| Method | Path | Description |
|---|---|---|
| GET | `/status` | Snapserver/Snapclient status |
| POST | `/enable` | Enable Snapserver and the CamillaDSP preamp |
| POST | `/disable` | Disable Snapserver and the CamillaDSP preamp |
| POST | `/restart-server` | Restart Snapserver |
| POST | `/restart-client` | Restart Snapclient |
| GET | `/shairport/config` | Shairport Sync settings of Snapserver's AirPlay sources: `{ path, exists, settings, editable }` |
| PUT | `/shairport/config` | Change settings: `{ "ignore_volume_control": "no", "volume_range_db": 60 }`. Restarts Snapserver if it is running (`?restart=false` skips that) |

Snapserver starts its own Shairport Sync instances with `-c /etc/shairport-snapcast.conf` (see [examples/configs/snapserver.conf](examples/configs/snapserver.conf)), so that file, not `/etc/shairport-sync.conf`, applies to AirPlay on a Beatnik server. The API edits its `general` group only: existing settings are rewritten in place, new ones appended, `null` removes a setting (Shairport Sync then uses its default); everything else in the file is kept. `settings` returns the whole group as it is in the file, `editable` lists the settings `PUT` accepts with their type, range or allowed values (`ignore_volume_control`, `volume_control_profile`, `volume_range_db`, `volume_max_db`, `default_airplay_volume`, `interpolation`, `playback_mode`, `drift_tolerance_in_seconds`, `resync_threshold_in_seconds`, `audio_backend_latency_offset_in_seconds`, `audio_backend_buffer_desired_length_in_seconds`). Other keys are rejected with `400`. A missing file is created. Override the path with the `SHAIRPORT_CONFIG_PATH` env var. See `examples/snapcast.service.ts` for an Angular client.

### Update (`/api/update`)
Updates run in the background (`202 Accepted`); poll `/status`. Only one update runs at a time (`409` otherwise). `bleno`, `api` and `raspotify` require the Debian package to be installed (`404` otherwise); the controller repository is expected in `$BEATNIK_HOME` (default `/home/beatnik`). CamillaDSP and its configs ship with the API package, so updating `api` also updates CamillaDSP; there is no separate CamillaDSP update.

Every build is published on GitHub as a **pre-release** and promoted to a release manually. By default `bleno` and `api` install the latest promoted release. With `?prerelease=true` on the `POST` they install the newest published release, pre-release or not (beta channel). A newer installed version is never downgraded; the status then says so. `controller` and `raspotify` ignore the flag.

| Method | Path | Description |
|---|---|---|
| GET | `/versions` | `{ versions[] }` – installed version of `api`, `bleno`, `raspotify` (Debian packages) and `controller` (Docker image tag or `org.opencontainers.image.version` label, plus `image` and `imageId`), and of the audio components `camilladsp`, `shairport-sync`, `librespot` (the binary shipped by `raspotify`), `snapserver`, `snapclient` (Debian package version, else parsed from the binary's `--version` output). `camilladsp` is the binary bundled with the API package. `updatable` is `true` only for `api`, `bleno`, `controller` and `raspotify`; `installed: false` / `version: null` if missing |
| GET | `/status` | `{ busy, targets[] }` – state and log tail of the last update per target; `prerelease` on `bleno`/`api` tells whether pre-releases were considered |
| POST | `/bleno` | Install the latest `beatnik-bleno` `.deb` release with apt (skipped if already up to date). `?prerelease=true` includes pre-releases |
| POST | `/controller` | `docker compose pull` + `docker compose up -d` in `~/beatnik-controller` (recreates the container if the image changed). Without a `docker-compose.yml` it only runs `docker pull` on the image of the `beatnik-controller` container |
| POST | `/raspotify` | `apt-get update` (only the raspotify repository, if `/etc/apt/sources.list.d/raspotify.list` exists) + `apt-get install --only-upgrade raspotify`; keeps the local `/etc/raspotify/conf` |
| POST | `/api` | Install the latest `beatnik-hardware-api` `.deb` release with apt in a transient systemd unit (the service restarts). `?prerelease=true` includes pre-releases |
| POST | `/all` | All of the above in order (`bleno`, `controller`, `raspotify`, `api`), API last. `?prerelease=true` applies to `bleno` and `api` |

Optional env vars: `BEATNIK_USER`, `BEATNIK_HOME`, `CONTROLLER_CONTAINER`, `CONTROLLER_IMAGE`. See `examples/update.service.ts` for an Angular client.

Example:
```bash
curl -X POST http://localhost:4410/api/hardware/apply \
  -H "Content-Type: application/json" \
  -d '{"hatId": "hifiberry-amp"}'
```

Applying a HAT or reboot requires a subsequent reboot to take effect on `config.txt` changes.

## Local Development

Test without a Pi by pointing the service at local files:

```bash
touch test-config.txt
mkdir -p test-camilla-configs
touch test-camilla-configs/profile-a.yml
ln -sf ./test-camilla-configs/profile-a.yml test-camilla.yml

cp examples/configs/shairport-snapcast.conf test-shairport.conf

CONFIG_PATH=./test-config.txt CAMILLA_CONFIG_DIR=./test-camilla-configs CAMILLA_CONFIG_PATH=./test-camilla.yml SHAIRPORT_CONFIG_PATH=./test-shairport.conf npm run dev
```

## Notes

- Applying a HAT overwrites `config.txt` and the active CamillaDSP config; back up existing configs before use.
- Release artifacts are built automatically via GitHub Actions on version tags and published as pre-releases; promoting one to a release (which devices then install) is a manual step (see [Releases](https://github.com/byrdsandbytes/beatnik-hardware-api/releases)).
