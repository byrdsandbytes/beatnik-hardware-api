# Beatnik Hardware API: Debian Package Install

Each GitHub release ships a `beatnik-hardware-api_<version>_arm64.deb` package for 64-bit Raspberry Pi OS. It installs the API with its production dependencies and CamillaDSP, registers the systemd services, and starts them. Releases with CamillaDSP v2 used `_all.deb` instead. No `npm`, NVM, or `setup.sh` is needed on the Pi.

Related guides: [Updating](UPDATING_DEB.md) · [Uninstalling](UNINSTALL_DEB.md) · [Script-based install](INSTALL.md)

## What the package installs

| Path | Content |
|------|---------|
| `/opt/beatnik-hardware-api/` | `dist/`, `node_modules/`, `package.json` |
| `/opt/beatnik-hardware-api/bin/camilladsp` | CamillaDSP, the version pinned in [CAMILLADSP_VERSION](../CAMILLADSP_VERSION) |
| `/opt/beatnik-hardware-api/camilladsp/` | Bundled CamillaDSP configs; copied on start to `/var/lib/beatnik-hardware-api/camilladsp` (existing files are kept) |
| `/etc/systemd/system/beatnik-hardware.service` | systemd unit (runs `/usr/bin/node dist/server.js` as root) |
| `/etc/systemd/system/camilladsp.service` | CamillaDSP unit, using `/opt/beatnik-hardware-api/bin/camilladsp` and the config in `/var/lib/beatnik-hardware-api/camilladsp/configs/client_config.yml` |
| `/etc/systemd/system/camilladsp-preamp.service` | Preamp CamillaDSP unit (port 1235), using the config in `/var/lib/beatnik-hardware-api/camilladsp/preamp/client_config.yml`; restarted by the preamp config API |

CamillaDSP is part of the package, so updating the package also updates CamillaDSP. An older binary in `/usr/local/bin/camilladsp` (installed by earlier OS images) is no longer used and can be removed.

On install, the package migrates the configs in `/var/lib/beatnik-hardware-api/camilladsp` to the format of the bundled CamillaDSP version (once; see [CAMILLADSP_V4_CONCEPT.md](CAMILLADSP_V4_CONCEPT.md)). It saves the previous configs in `backup-v2-<time>/` next to them, together with a `restore.sh`, and writes the result to `migration-report.json` (also returned by `GET /api/hardware/status` as `camillaMigration`). Configs that CamillaDSP rejects keep their content and are listed there; if the active config is one of them, the device switches to `stereo-default.yaml` (preamp: `line-in-bypass-48k.yml`).

## Prerequisites

- 64-bit Raspberry Pi OS (Bookworm or newer recommended) with `sudo` access.
- A **system** Node.js 22 or newer at `/usr/bin/node`. The package depends on `nodejs (>= 22.0.0)`; a Node.js installed through NVM does not satisfy this.

Check what you have:
```bash
node --version
which node   # must be /usr/bin/node
```

If Node.js 22 is missing, install it from NodeSource:
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
```

## Install

1. Download the latest `.deb` from the [releases page](https://github.com/byrdsandbytes/beatnik-hardware-api/releases/latest), for example:
   ```bash
   VERSION=0.7.2   # replace with the latest version
   wget https://github.com/byrdsandbytes/beatnik-hardware-api/releases/download/v${VERSION}/beatnik-hardware-api_${VERSION}_arm64.deb
   ```
2. Install it with `apt` so dependencies are resolved:
   ```bash
   sudo apt-get install ./beatnik-hardware-api_${VERSION}_arm64.deb
   ```

The post-install script reloads systemd, enables the service on boot, and starts it.

### If the install hangs

In releases up to 0.8.0, the post-install script waits for `camilladsp-preamp.service` to start. That service waits for Snapserver's line-in pipe, so on devices without a running Snapserver the install never finishes. Don't press Ctrl+C, because that leaves the package half configured. Instead, open a second SSH session and stop the preamp:

```bash
sudo systemctl stop camilladsp-preamp.service
```

The install then finishes normally. The preamp is still enabled and starts once Snapserver provides the pipe. Newer releases start the CamillaDSP services without waiting. They also enable and restart the preamp only on servers, meaning devices where `snapserver.service` is enabled. Clients are left alone.

## Coming from the script install?

The script install (`setup.sh`) and the package use the same service name. Remove the old install first so the two do not conflict:

```bash
sudo systemctl stop beatnik-hardware.service
rm -rf ~/beatnik-hardware-api
```

Then install the package as above; it replaces the old service file.

## Verify

```bash
sudo systemctl status beatnik-hardware.service
curl http://localhost:3000/api/hardware/status
```

Logs:
```bash
journalctl -u beatnik-hardware.service -f
```

## Notes

- The in-app update routes (`/api/update/api`) run `setup.sh` and are meant for the script install. On a package install, update with the steps in the [Updating guide](UPDATING_DEB.md).
- Edit the service (for example to set `CONFIG_PATH`) with `sudo systemctl edit beatnik-hardware.service`; overrides survive package upgrades.
