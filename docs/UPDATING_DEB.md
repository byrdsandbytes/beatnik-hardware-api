# Beatnik Hardware API: Updating the Debian Package

Related guides: [Install](INSTALL_DEB.md) · [Uninstall](UNINSTALL_DEB.md)

## Update

1. Check the installed version:
   ```bash
   dpkg-query -W beatnik-hardware-api
   ```
2. Download the new `.deb` from the [releases page](https://github.com/byrdsandbytes/beatnik-hardware-api/releases/latest):
   ```bash
   VERSION=0.7.3   # replace with the new version
   wget https://github.com/byrdsandbytes/beatnik-hardware-api/releases/download/v${VERSION}/beatnik-hardware-api_${VERSION}_arm64.deb
   ```
3. Install it over the existing version:
   ```bash
   sudo apt-get install ./beatnik-hardware-api_${VERSION}_arm64.deb
   ```

dpkg replaces the files in `/opt/beatnik-hardware-api`, and the post-install script reloads systemd and restarts the service. No manual stop or start is needed. If the update hangs, see [If the install hangs](INSTALL_DEB.md#if-the-install-hangs).

## Verify

```bash
dpkg-query -W beatnik-hardware-api
sudo systemctl status beatnik-hardware.service
curl http://localhost:3000/api/hardware/status
```

## Your service file changes

The service file in `/etc/systemd/system` is treated by dpkg as a configuration file. If you edited it directly, dpkg asks whether to keep your version or install the new one. To avoid this, put customisations in a drop-in instead:

```bash
sudo systemctl edit beatnik-hardware.service
```

To skip the prompt and keep your edited file during an update, use:
```bash
sudo apt-get install -o Dpkg::Options::="--force-confold" ./beatnik-hardware-api_${VERSION}_arm64.deb
```

## Downgrade

Install an older `.deb` the same way. Add `--allow-downgrades`:
```bash
sudo apt-get install --allow-downgrades ./beatnik-hardware-api_<older-version>_all.deb
```

Releases with CamillaDSP v2 end in `_all.deb`. After downgrading to one of them, restore the v2 configs that were saved when CamillaDSP v4 was installed:
```bash
sudo sh /var/lib/beatnik-hardware-api/camilladsp/backup-v2-*/restore.sh
```
If there is more than one `backup-v2-*` folder, run the `restore.sh` of the oldest one.

## Notes

- Updates are manual; the package does not add an apt repository.
- The in-app update route (`POST /api/update/api`) performs the same steps automatically: it downloads the latest `.deb` from GitHub and installs it with `apt-get` (keeping edited service files). It requires the package install; for the script install use `./setup.sh`.
