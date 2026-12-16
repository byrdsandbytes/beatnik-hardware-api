import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import path from 'path';
import { promisify } from 'util';
import { getCamillaBinary } from './camilla-binary';

const execFileAsync = promisify(execFile);

export type UpdateTarget = 'bleno' | 'controller' | 'shairport-sync' | 'api';
export type UpdateRequest = UpdateTarget | 'all';
// Third-party audio components: version is reported, but they are not updated on their own
// (camilladsp ships with the api package, nqptp with shairport-sync)
export type ComponentTarget = 'camilladsp' | 'nqptp' | 'librespot' | 'snapserver' | 'snapclient';
export type VersionTarget = UpdateTarget | ComponentTarget;

export interface VersionInfo {
  target: VersionTarget;
  installed: boolean;
  version: string | null;
  // True if the target can be updated via POST /update/:target
  updatable: boolean;
  // Controller only: Docker image reference and ID of the running container
  image?: string;
  imageId?: string;
}

export type UpdateState = 'idle' | 'running' | 'success' | 'failed';

export interface UpdateStatus {
  target: UpdateTarget;
  state: UpdateState;
  startedAt?: string;
  finishedAt?: string;
  message?: string;
  output?: string;
}

export class UpdateError extends Error {
  constructor(message: string, public statusCode: number) {
    super(message);
  }
}

// The API runs as root, but the controller lives in the beatnik user's home directory
const BEATNIK_USER = process.env.BEATNIK_USER || 'beatnik';
const BEATNIK_HOME = process.env.BEATNIK_HOME || `/home/${BEATNIK_USER}`;
const CONTROLLER_CONTAINER = process.env.CONTROLLER_CONTAINER || 'beatnik-controller';
const UPDATE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_OUTPUT_CHARS = 4000;

export const UPDATE_TARGETS: UpdateTarget[] = ['bleno', 'controller', 'shairport-sync', 'api'];

// The API itself goes last because its update restarts this process
const ALL_ORDER: UpdateTarget[] = ['bleno', 'controller', 'shairport-sync', 'api'];

const DIRS = {
  controller: path.join(BEATNIK_HOME, 'beatnik-controller'),
};

// Targets installed as Debian packages from the assets of the latest GitHub release
interface DebTarget {
  // Packages to install, main package first. Each needs an asset <package>_<version>_<arch>.deb
  packages: string[];
  repo: string;
  // Only update if the main package is installed (404 otherwise), so a script install is left alone
  requireInstalled: boolean;
  // Run `apt-get update` first: the packages pull in libraries from the Debian repositories
  refreshIndex: boolean;
  // The API restarts itself during the update, so apt must run outside this service
  detached: boolean;
  // dpkg policy for edited config files: keep the local file (confold) or take the package's (confnew)
  conffiles: 'confold' | 'confnew';
  // Skip apt's recommended packages (e.g. graphics drivers recommended by the FFmpeg libraries)
  noRecommends?: boolean;
}

const DEB_TARGETS: Partial<Record<UpdateTarget, DebTarget>> = {
  bleno: {
    packages: ['beatnik-bleno'],
    repo: 'byrdsandbytes/beatnik-bleno',
    requireInstalled: true,
    refreshIndex: false,
    detached: false,
    conffiles: 'confold',
  },
  // Beatnik builds of Shairport Sync 5 and its AirPlay 2 timing daemon, released together
  // (their shared memory interface versions must match). The shairport-sync package replaces
  // the Debian package of the same name. Its /etc/shairport-sync.conf pins the stdout format
  // Snapserver expects, so it must win over the config of the previous package (confnew; the
  // old file is kept as .dpkg-old).
  'shairport-sync': {
    packages: ['shairport-sync', 'nqptp'],
    repo: 'byrdsandbytes/beatnik-shairport-sync',
    requireInstalled: false,
    refreshIndex: true,
    detached: false,
    conffiles: 'confnew',
    noRecommends: true,
  },
  api: {
    packages: ['beatnik-hardware-api'],
    repo: 'byrdsandbytes/beatnik-hardware-api',
    requireInstalled: true,
    refreshIndex: false,
    detached: true,
    conffiles: 'confold',
  },
};

interface ReleaseDeb {
  packageName: string;
  version: string;
  name: string;
  url: string;
}

// Debian packages are checked first (in order), then the binary's version output
interface ComponentSource {
  packages: string[];
  binary: string;
  versionArgs: string[];
}

const COMPONENTS: Record<ComponentTarget, ComponentSource> = {
  // Bundled with the API package (bin/camilladsp), so it is updated together with `api`
  camilladsp: { packages: [], binary: getCamillaBinary(), versionArgs: ['--version'] },
  // AirPlay 2 timing daemon, installed together with `shairport-sync`
  nqptp: { packages: ['nqptp'], binary: 'nqptp', versionArgs: ['-V'] },
  librespot: { packages: ['raspotify', 'librespot'], binary: 'librespot', versionArgs: ['--version'] },
  snapserver: { packages: ['snapserver'], binary: 'snapserver', versionArgs: ['--version'] },
  snapclient: { packages: ['snapclient'], binary: 'snapclient', versionArgs: ['--version'] },
};

const COMPONENT_TARGETS = Object.keys(COMPONENTS) as ComponentTarget[];

const DOWNLOAD_DIR = '/tmp/beatnik-update';

const tail = (text: string) => text.trim().slice(-MAX_OUTPUT_CHARS);
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export class UpdateService {
  private statuses = new Map<UpdateTarget, UpdateStatus>(
    UPDATE_TARGETS.map((target) => [target, { target, state: 'idle' as UpdateState }])
  );
  private busy = false;

  isBusy(): boolean {
    return this.busy;
  }

  getStatus(): UpdateStatus[] {
    return UPDATE_TARGETS.map((target) => ({ ...this.statuses.get(target)! }));
  }

  /**
   * Validates the request and starts the update in the background.
   * Returns the targets that will be updated.
   */
  async start(request: UpdateRequest): Promise<UpdateTarget[]> {
    if (this.busy) {
      throw new UpdateError('An update is already running', 409);
    }

    const targets = request === 'all' ? ALL_ORDER : [request];
    for (const target of targets) {
      await this.assertAvailable(target);
    }

    this.busy = true;
    for (const target of targets) {
      this.statuses.set(target, { target, state: 'idle' });
    }
    void this.runSequence(targets);
    return targets;
  }

  private async assertAvailable(target: UpdateTarget): Promise<void> {
    const deb = DEB_TARGETS[target];
    if (!deb?.requireInstalled) return; // Docker only needs the container, not a directory

    const [packageName] = deb.packages;
    if (!(await this.getInstalledVersion(packageName))) {
      throw new UpdateError(`Cannot update ${target}: package ${packageName} is not installed`, 404);
    }
  }

  private async runSequence(targets: UpdateTarget[]): Promise<void> {
    try {
      for (const target of targets) {
        const ok = await this.runTarget(target);
        if (!ok) break;
      }
    } finally {
      this.busy = false;
    }
  }

  private async runTarget(target: UpdateTarget): Promise<boolean> {
    const status: UpdateStatus = {
      target,
      state: 'running',
      startedAt: new Date().toISOString(),
    };
    this.statuses.set(target, status);

    try {
      const result = await this.execute(target);
      Object.assign(status, { state: 'success', ...result });
      return true;
    } catch (error: any) {
      const output = tail(`${error?.stdout ?? ''}\n${error?.stderr ?? ''}`);
      Object.assign(status, {
        state: 'failed',
        message: this.failureMessage(error),
        output,
      });
      console.error(`Update of ${target} failed:`, error);
      return false;
    } finally {
      status.finishedAt = new Date().toISOString();
    }
  }

  private failureMessage(error: any): string {
    const lastStderrLine = String(error?.stderr ?? '').trim().split('\n').pop();
    if (lastStderrLine) return lastStderrLine;
    return error instanceof Error ? error.message.split('\n')[0] : 'Update failed';
  }

  private async execute(target: UpdateTarget): Promise<{ message: string; output?: string }> {
    switch (target) {
      case 'bleno':
      case 'shairport-sync':
      case 'api':
        return this.updateDeb(target);
      case 'controller':
        return this.updateController();
    }
  }

  /** Runs a command with root privileges (via sudo when not already root). */
  private async asRoot(file: string, args: string[], options: { cwd?: string; timeout?: number } = {}) {
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const [command, commandArgs] = isRoot ? [file, args] : ['sudo', ['-n', file, ...args]];
    return execFileAsync(command, commandArgs, {
      cwd: options.cwd,
      timeout: options.timeout ?? UPDATE_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
    });
  }

  private docker(args: string[], cwd?: string) {
    return this.asRoot('docker', args, { cwd });
  }

  private systemctl(args: string[]) {
    return this.asRoot('systemctl', args, { timeout: 60_000 });
  }

  private async updateController() {
    const dir = DIRS.controller;
    const hasCompose = await fs
      .access(path.join(dir, 'docker-compose.yml'))
      .then(() => true, () => false);

    return hasCompose ? this.updateControllerWithCompose(dir) : this.updateControllerWithPull();
  }

  /** Pulls the image and recreates the container if the image changed. */
  private async updateControllerWithCompose(dir: string) {
    const containerImageId = async () => {
      try {
        const { stdout } = await this.docker(['inspect', '--format', '{{.Image}}', CONTROLLER_CONTAINER]);
        return stdout.trim();
      } catch {
        return '';
      }
    };

    const before = await containerImageId();
    const pull = await this.docker(['compose', 'pull'], dir);
    const up = await this.docker(['compose', 'up', '-d'], dir);
    const after = await containerImageId();

    return {
      message: before !== after
        ? 'Controller updated and container recreated'
        : 'Controller is already up to date',
      output: tail(`${pull.stdout}\n${pull.stderr}\n${up.stdout}\n${up.stderr}`),
    };
  }

  /** Fallback when there is no docker-compose.yml: pull only, the container is not recreated. */
  private async updateControllerWithPull() {
    const image = await this.getControllerImage();
    const imageId = async () => {
      try {
        const { stdout } = await this.docker(['image', 'inspect', '--format', '{{.Id}}', image]);
        return stdout.trim();
      } catch {
        return '';
      }
    };

    const before = await imageId();
    const { stdout, stderr } = await this.docker(['pull', image]);
    const after = await imageId();

    return {
      message: before !== after
        ? `Pulled new controller image ${image}. Recreate the container to use it.`
        : `Controller image ${image} is already up to date`,
      output: tail(`${stdout}\n${stderr}`),
    };
  }

  private async getControllerImage(): Promise<string> {
    if (process.env.CONTROLLER_IMAGE) return process.env.CONTROLLER_IMAGE;
    try {
      const { stdout } = await this.docker(['inspect', '--format', '{{.Config.Image}}', CONTROLLER_CONTAINER]);
      const image = stdout.trim();
      if (image) return image;
    } catch {
      // fall through
    }
    throw new Error(
      `Could not determine controller image from container "${CONTROLLER_CONTAINER}". Set CONTROLLER_IMAGE.`
    );
  }

  /**
   * Installed versions of the API, bleno, Shairport Sync (Debian packages), the controller
   * (Docker image) and the audio components (CamillaDSP, nqptp, librespot, Snapserver, Snapclient).
   */
  async getVersions(): Promise<VersionInfo[]> {
    return Promise.all([
      ...UPDATE_TARGETS.map((target) => this.getVersion(target)),
      ...COMPONENT_TARGETS.map((target) => this.getComponentVersion(target)),
    ]);
  }

  private async getVersion(target: UpdateTarget): Promise<VersionInfo> {
    const deb = DEB_TARGETS[target];
    if (!deb) return this.getControllerVersion();

    const [packageName] = deb.packages;
    let version = await this.getInstalledVersion(packageName);
    if (!version && target === 'api') {
      // Not installed as a package (e.g. source install): use package.json
      version = await this.getPackageJsonVersion();
    }
    if (!version && target === 'shairport-sync') {
      // Built from source (older OS images): ask the binary
      version = await this.getBinaryVersion('shairport-sync', ['-V']);
    }
    return { target, installed: version !== null, version, updatable: true };
  }

  private async getComponentVersion(target: ComponentTarget): Promise<VersionInfo> {
    const { packages, binary, versionArgs } = COMPONENTS[target];
    for (const packageName of packages) {
      const version = await this.getInstalledVersion(packageName);
      if (version) return { target, installed: true, version, updatable: false };
    }
    const version = await this.getBinaryVersion(binary, versionArgs);
    return { target, installed: version !== null, version, updatable: false };
  }

  /** Runs e.g. `camilladsp --version` and extracts the first x.y[.z] version number. */
  private async getBinaryVersion(binary: string, args: string[]): Promise<string | null> {
    let output: string;
    try {
      const { stdout, stderr } = await execFileAsync(binary, args, { timeout: 5_000 });
      output = `${stdout}\n${stderr}`;
    } catch (error: any) {
      // Some binaries print their version but exit non-zero; a missing binary has no output
      output = `${error?.stdout ?? ''}\n${error?.stderr ?? ''}`;
    }
    const match = output.match(/\d+\.\d+(?:\.\d+)?/);
    return match ? match[0] : null;
  }

  private async getPackageJsonVersion(): Promise<string | null> {
    try {
      const file = path.resolve(__dirname, '../../package.json');
      return JSON.parse(await fs.readFile(file, 'utf-8')).version ?? null;
    } catch {
      return null;
    }
  }

  private async getControllerVersion(): Promise<VersionInfo> {
    try {
      const { stdout } = await this.docker([
        'inspect',
        '--format',
        '{{.Config.Image}}|{{.Image}}|{{index .Config.Labels "org.opencontainers.image.version"}}',
        CONTROLLER_CONTAINER,
      ]);
      const [image, imageId, label] = stdout.trim().split('|');
      const tag = image.includes(':') ? image.split(':').pop()! : 'latest';
      const labelVersion = label && label !== '<no value>' ? label : null;
      return { target: 'controller', installed: true, version: labelVersion ?? tag, updatable: true, image, imageId };
    } catch {
      return { target: 'controller', installed: false, version: null, updatable: true };
    }
  }

  private async getInstalledVersion(packageName: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync('dpkg-query', ['-W', '-f=${Version}', packageName]);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  /** True if the installed Debian version is the same as or newer than the candidate. */
  private async isUpToDate(installed: string | null, candidate: string): Promise<boolean> {
    if (!installed) return false;
    try {
      await execFileAsync('dpkg', ['--compare-versions', installed, 'ge', candidate]);
      return true;
    } catch {
      return false;
    }
  }

  private async getArchitecture(): Promise<string> {
    const { stdout } = await execFileAsync('dpkg', ['--print-architecture']);
    return stdout.trim();
  }

  /**
   * Finds the latest release and, for every package of the target, the .deb asset matching
   * this device's architecture. The version is the one in the asset name
   * (<package>_<version>_<arch>.deb), not the release tag: the beatnik-shairport-sync release
   * carries two packages with their own versions.
   */
  private async getLatestDebs(target: DebTarget): Promise<ReleaseDeb[]> {
    const response = await fetch(`https://api.github.com/repos/${target.repo}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'beatnik-hardware-api' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`GitHub release lookup failed (HTTP ${response.status})`);
    }

    const release = (await response.json()) as {
      tag_name: string;
      assets: { name: string; browser_download_url: string }[];
    };
    const arch = await this.getArchitecture();

    return target.packages.map((packageName) => {
      const pattern = new RegExp(`^${escapeRegExp(packageName)}_(.+)_(${escapeRegExp(arch)}|all)\\.deb$`);
      for (const asset of release.assets) {
        const match = asset.name.match(pattern);
        if (match) {
          return { packageName, version: match[1], name: asset.name, url: asset.browser_download_url };
        }
      }
      throw new Error(`No ${packageName} .deb for ${arch} found in release ${release.tag_name}`);
    });
  }

  private async download(url: string, name: string): Promise<string> {
    await fs.mkdir(DOWNLOAD_DIR, { recursive: true, mode: 0o755 });
    const filePath = path.join(DOWNLOAD_DIR, path.basename(name));

    const response = await fetch(url, { signal: AbortSignal.timeout(UPDATE_TIMEOUT_MS) });
    if (!response.ok) {
      throw new Error(`Download failed (HTTP ${response.status})`);
    }
    await fs.writeFile(filePath, Buffer.from(await response.arrayBuffer()));
    await fs.chmod(filePath, 0o644);
    return filePath;
  }

  /**
   * Downloads the .deb packages of the latest release and installs them with apt, which
   * upgrades them in place and restarts their services (same as the manual update guides).
   */
  private async updateDeb(target: UpdateTarget) {
    const deb = DEB_TARGETS[target]!;
    const latest = await this.getLatestDebs(deb);
    const installed = await Promise.all(deb.packages.map((name) => this.getInstalledVersion(name)));
    const upToDate = await Promise.all(latest.map((asset, i) => this.isUpToDate(installed[i], asset.version)));

    if (upToDate.every(Boolean)) {
      const list = latest.map((asset, i) => `${asset.packageName} (${installed[i]})`).join(' and ');
      return { message: `${list} ${latest.length > 1 ? 'are' : 'is'} already up to date` };
    }

    const changes = latest
      .map((asset, i) => `${asset.packageName} ${installed[i] ?? '(not installed)'} -> ${asset.version}`)
      .join(', ');
    const files: string[] = [];
    for (const asset of latest) {
      files.push(await this.download(asset.url, asset.name));
    }
    const aptArgs = [
      'install', '-y',
      '-o', `Dpkg::Options::=--force-${deb.conffiles}`, // no prompt about edited config files
      ...(deb.noRecommends ? ['--no-install-recommends'] : []),
      ...files,
    ];
    const aptEnv = ['env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get'];

    if (deb.detached) {
      // Own systemd unit so apt survives the restart of this service
      const unit = `beatnik-api-update-${Date.now()}`;
      await this.asRoot(
        'systemd-run',
        [`--unit=${unit}`, '--collect', '--setenv=DEBIAN_FRONTEND=noninteractive', 'apt-get', ...aptArgs],
        { timeout: 30_000 }
      );
      return {
        message: `Updating ${changes}. The service will restart shortly.`,
        output: `Running as systemd unit ${unit}. Follow with: journalctl -u ${unit}`,
      };
    }

    let output = '';
    if (deb.refreshIndex) {
      // A stale package index makes apt fail on the new dependencies; without network the
      // download above would already have failed, so an error here is only reported
      try {
        const update = await this.asRoot(aptEnv[0], [...aptEnv.slice(1), 'update']);
        output += `${update.stdout}\n${update.stderr}\n`;
      } catch (error: any) {
        output += `apt-get update failed, continuing with the existing package index:\n${error?.stderr ?? error}\n`;
      }
    }

    const { stdout, stderr } = await this.asRoot(aptEnv[0], [...aptEnv.slice(1), ...aptArgs]);
    output += `${stdout}\n${stderr}`;

    const notes = target === 'shairport-sync' ? await this.afterShairportSyncUpdate() : [];
    return {
      message: [`Updated ${changes}`, ...notes].join('. '),
      output: tail(output),
    };
  }

  /**
   * Snapserver starts its own Shairport Sync instances, so the standalone service stays off,
   * nqptp (AirPlay 2 timing) must run, and Snapserver has to restart to use the new binary:
   * the instances it started keep running the old one until then.
   */
  private async afterShairportSyncUpdate(): Promise<string[]> {
    const notes: string[] = [];

    await this.systemctl(['disable', '--now', 'shairport-sync.service']).catch(() => undefined);
    await this.systemctl(['enable', '--now', 'nqptp.service']).catch((error) => {
      notes.push(`nqptp could not be started (${this.failureMessage(error)}), AirPlay 2 needs it`);
    });

    const snapserverActive = await this.systemctl(['is-active', '--quiet', 'snapserver']).then(() => true, () => false);
    if (snapserverActive) {
      await this.systemctl(['restart', 'snapserver']);
      notes.push('Snapserver restarted so it uses the new Shairport Sync');
    } else {
      notes.push('Snapserver is not running, nothing to restart');
    }

    // A source build from an older OS image would shadow the package in PATH
    const sourceBuild = '/usr/local/bin/shairport-sync';
    if (await fs.access(sourceBuild).then(() => true, () => false)) {
      notes.push(`Warning: ${sourceBuild} exists and takes precedence over the package, remove it`);
    }
    return notes;
  }
}

export const updateService = new UpdateService();
