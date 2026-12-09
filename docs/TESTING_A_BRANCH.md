# Beatnik Hardware API: Testing a Branch on a Pi

This guide is for developers who want to run a specific Git branch on a Pi that currently has the Debian package installed. It covers removing the package, building the branch from source, updating to newer commits, and going back to the package afterwards.

Related guides: [Build from Source](BUILD_FROM_SOURCE.md) · [Uninstall the Debian Package](UNINSTALL_DEB.md) · [Debian Package Install](INSTALL_DEB.md)

The source build goes into `/opt/beatnik-hardware-api`, the same folder the package uses. The service files in the repository already point there, so you can copy them as they are.

> **Warning:** Do not run `setup.sh` or the `/api/update/api` route on a branch install. They replace your build with the latest release.

---

## 1. Remove the Debian package

Purge the package, so that the service files from your branch are used instead of the packaged ones:

```bash
sudo apt-get purge beatnik-hardware-api
sudo systemctl daemon-reload
sudo systemctl reset-failed
sudo rm -rf /opt/beatnik-hardware-api
```

This stops and removes `beatnik-hardware.service`, `camilladsp.service` and `camilladsp-preamp.service`. It keeps:

- `/boot/firmware/config.txt` with the soundcard settings the API wrote.
- Your CamillaDSP configs in `/var/lib/beatnik-hardware-api/camilladsp`.
- An older CamillaDSP binary in `/usr/local/bin/camilladsp`, if the OS image installed one. The services no longer use it.
- Node.js.

## 2. Check the prerequisites

```bash
node --version    # must be 22 or newer
which node        # must be /usr/bin/node, the service files use this path
npm --version
git --version
```

If `git` is missing, install it with `sudo apt-get install -y git`. Node.js from NodeSource includes `npm`. If Node.js is missing, see [INSTALL_DEB.md](INSTALL_DEB.md#prerequisites).

## 3. Clone the branch

Replace the branch name with the one you want to test:

```bash
BRANCH=feature/ba-1-fix-usb-audio-out-in-comibination-with

sudo mkdir -p /opt/beatnik-hardware-api
sudo chown "$USER": /opt/beatnik-hardware-api
git clone --branch "$BRANCH" https://github.com/byrdsandbytes/beatnik-hardware-api.git /opt/beatnik-hardware-api
cd /opt/beatnik-hardware-api
```

## 4. Build

```bash
npm ci
npm run build
scripts/fetch-camilladsp.sh               # CamillaDSP for the Pi into bin/, version from CAMILLADSP_VERSION
sudo node dist/migrate-camilla.js device  # migrates the configs in /var/lib once, like the package does
```

`npm ci` installs the development dependencies too, because the TypeScript compiler is one of them. On boards with little memory, such as the Pi 3A+ or Zero 2 W, the build can take a few minutes. If it runs out of memory, see [Building on another machine](#building-on-another-machine).

## 5. Install and start the services

```bash
cd /opt/beatnik-hardware-api
sudo cp beatnik-hardware.service camilladsp.service camilladsp-preamp.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now --no-block beatnik-hardware.service camilladsp.service camilladsp-preamp.service
```

`--no-block` is needed because `camilladsp-preamp.service` waits, with no time limit, until Snapserver has created the line-in pipe `/tmp/snap-line-in`. Without the flag, `systemctl` waits for it too, and on devices without line-in it never returns. If that already happened, press Ctrl+C: the services stay enabled, and the others start normally.

## 6. Verify

```bash
cd /opt/beatnik-hardware-api && git log --oneline -1   # the commit you are testing
sudo systemctl status beatnik-hardware.service --no-pager
curl http://localhost:3000/api/hardware/status
```

Logs:

```bash
sudo journalctl -u beatnik-hardware.service -f
sudo journalctl -u camilladsp.service -f
```

---

## Updating to the latest commit of the branch

```bash
cd /opt/beatnik-hardware-api
git pull
npm ci
npm run build
scripts/fetch-camilladsp.sh   # picks up a changed CAMILLADSP_VERSION
sudo cp beatnik-hardware.service camilladsp.service camilladsp-preamp.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl restart --no-block beatnik-hardware.service camilladsp.service camilladsp-preamp.service
```

## Switching to another branch

```bash
cd /opt/beatnik-hardware-api
git fetch
git checkout <other-branch>
git pull
```

Then build and restart as in [Updating to the latest commit](#updating-to-the-latest-commit-of-the-branch).

## Testing changed CamillaDSP configs

On start, the API copies only the configs that are **missing** from `/var/lib/beatnik-hardware-api/camilladsp`; it never overwrites existing files. If your branch changes a bundled config, delete the old copy so the new one is copied on the next start:

```bash
sudo rm /var/lib/beatnik-hardware-api/camilladsp/configs/<name>.yaml
sudo systemctl restart beatnik-hardware.service
```

The active config, `client_config.yml`, is a symlink to one of these files. If you delete the file it points to, select a config again in the app.

## Building on another machine

If the Pi is too slow or runs out of memory, build on your computer and copy the output over. The Pi still needs the production dependencies.

On your computer:

```bash
git checkout <branch>
npm ci
npm run build
rsync -av --delete dist camilladsp package.json package-lock.json *.service beatnik@<pi-hostname>:/opt/beatnik-hardware-api/
```

On the Pi:

```bash
cd /opt/beatnik-hardware-api
npm ci --omit=dev
```

Then continue with [step 5](#5-install-and-start-the-services).

---

## Going back to the Debian package

When you are done testing, remove everything the source build added, then install the released package again.

### 1. Stop and disable the services

```bash
sudo systemctl disable --now beatnik-hardware.service camilladsp.service camilladsp-preamp.service
```

Stopping does not hang, unlike starting, so `--no-block` is not needed here. Wait for the command to return, so the services are stopped before you delete their files.

### 2. Remove the service files

```bash
sudo rm -f /etc/systemd/system/beatnik-hardware.service \
           /etc/systemd/system/camilladsp.service \
           /etc/systemd/system/camilladsp-preamp.service
sudo rm -rf /etc/systemd/system/beatnik-hardware.service.d
sudo systemctl daemon-reload
sudo systemctl reset-failed
```

Remove these before installing the package. If they are still there, `apt` asks during the install whether to keep your version or use the package's version.

### 3. Remove the source build

```bash
sudo rm -rf /opt/beatnik-hardware-api
```

This deletes the clone, including `.git`, `node_modules` with the development dependencies, and `dist`.

### 4. Remove other development leftovers

These are optional, but they free space on small SD cards:

```bash
rm -rf ~/.npm/_cacache                                # npm download cache from npm ci
sudo rm -f /etc/avahi/services/beatnik-hardware.service   # mDNS file, normally removed on a clean stop
```

If you built on another machine and copied the files over, there is nothing else to clean up on the Pi.

### 5. Decide what to do with the CamillaDSP configs

The configs in `/var/lib/beatnik-hardware-api/camilladsp` are not part of the build, so they stay. The package keeps them as they are and only adds files that are missing. That has two consequences:

- Configs that your branch added or changed are kept.
- The active config still contains the playback device written by the branch.

To start again from the configs that ship with the package, delete the folder. The package copies its configs back on the next start, and you then need to select a config again in the app:

```bash
sudo rm -rf /var/lib/beatnik-hardware-api/camilladsp
```

`/boot/firmware/config.txt` is not changed either. It keeps the soundcard you last applied.

### 6. Install the package

Download the release and install it, as described in [INSTALL_DEB.md](INSTALL_DEB.md#install):

```bash
VERSION=0.8.0   # replace with the release you want
wget https://github.com/byrdsandbytes/beatnik-hardware-api/releases/download/v${VERSION}/beatnik-hardware-api_${VERSION}_arm64.deb
sudo apt-get install ./beatnik-hardware-api_${VERSION}_arm64.deb
rm beatnik-hardware-api_${VERSION}_arm64.deb
```

The install script enables and starts all three services. If the install hangs, see [If the install hangs](INSTALL_DEB.md#if-the-install-hangs).

### 7. Apply the soundcard again

Select your soundcard once more in the app, or apply it with the API. The released version then writes its own playback device into the CamillaDSP config:

```bash
curl -X POST http://localhost:3000/api/hardware/apply -H 'Content-Type: application/json' -d '{"hatId":"<your-soundcard-id>"}'
```

Reboot if the API reports `"rebootRequired": true` and the soundcard is different from before.

### 8. Verify

```bash
dpkg -l beatnik-hardware-api                     # state "ii" and the version you installed
ls /opt/beatnik-hardware-api                     # dist, node_modules, package.json, camilladsp; no .git
systemctl status beatnik-hardware.service camilladsp.service --no-pager
curl http://localhost:3000/api/hardware/status
```
