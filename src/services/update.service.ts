import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import path from 'path';
import { promisify } from 'util';
import { getCamillaBinary } from './camilla-binary';

const execFileAsync = promisify(execFile);

export type UpdateTarget = 'bleno' | 'controller' | 'api' | 'raspotify';
export type UpdateRequest = UpdateTarget | 'all';
// Third-party audio components: version is reported, but they are not updated by this API
export type ComponentTarget = 'camilladsp' | 'shairport-sync' | 'librespot' | 'snapserver' | 'snapclient';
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

// Options for one update run. `prerelease` applies to the Debian package targets (bleno, api):
// they then consider GitHub pre-releases as well, otherwise only the promoted latest release.
export interface UpdateOptions {
  prerelease: boolean;
}

export const DEFAULT_UPDATE_OPTIONS: UpdateOptions = { prerelease: false };

export interface UpdateStatus {
  target: UpdateTarget;
  state: UpdateState;
  prerelease?: boolean; // Debian package targets: whether pre-releases were considered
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

export const UPDATE_TARGETS: UpdateTarget[] = ['bleno', 'controller', 'raspotify', 'api'];

// The API itself goes last because its update restarts this process
const ALL_ORDER: UpdateTarget[] = ['bleno', 'controller', 'raspotify', 'api'];

const DIRS = {
  controller: path.join(BEATNIK_HOME, 'beatnik-controller'),
};

// Targets installed as Debian packages and updated from the latest GitHub release
interface DebTarget {
  packageName: string;
  repo: string;
  // The API restarts itself during the update, so apt must run outside this service
  detached: boolean;
}

const DEB_TARGETS: Partial<Record<UpdateTarget, DebTarget>> = {
  bleno: { packageName: 'beatnik-bleno', repo: 'byrdsandbytes/beatnik-bleno', detached: false },
  api: { packageName: 'beatnik-hardware-api', repo: 'byrdsandbytes/beatnik-hardware-api', detached: true },
};

interface GitHubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: { name: string; browser_download_url: string }[];
}

/**
 * Compares two version strings (an optional leading `v` is ignored) part by part:
 * numeric parts numerically, anything else as text. Like semver, a version with a
 * textual suffix (`1.0.0-beta.1`) is lower than the same version without it (`1.0.0`),
 * while an extra numeric part is higher (`0.8.6.1` > `0.8.6`). Returns <0, 0 or >0.
 */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.replace(/^v/, '').split(/[.\-+]/);
  const isNum = (p: string) => /^\d+$/.test(p);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return isNum(y) ? -1 : 1;
    if (y === undefined) return isNum(x) ? 1 : -1;
    const diff = isNum(x) && isNum(y) ? Number(x) - Number(y) : x.localeCompare(y);
    if (diff !== 0) return diff;
  }
  return 0;
}

// Targets installed from a third-party apt repository and upgraded with plain apt
interface AptTarget {
  packageName: string;
  // Source list added by the vendor's install script; only this one is refreshed when it exists
  sourceList: string;
}

const APT_TARGETS: Partial<Record<UpdateTarget, AptTarget>> = {
  raspotify: { packageName: 'raspotify', sourceList: '/etc/apt/sources.list.d/raspotify.list' },
};

// Debian packages are checked first (in order), then the binary's version output
interface ComponentSource {
  packages: string[];
  binary: string;
  versionArgs: string[];
}

const COMPONENTS: Record<ComponentTarget, ComponentSource> = {
  // Bundled with the API package (bin/camilladsp), so it is updated together with `api`
  camilladsp: { packages: [], binary: getCamillaBinary(), versionArgs: ['--version'] },
  'shairport-sync': { packages: ['shairport-sync'], binary: 'shairport-sync', versionArgs: ['-V'] },
  // The raspotify package (see APT_TARGETS) ships librespot; its own version is reported here
  librespot: { packages: ['librespot'], binary: 'librespot', versionArgs: ['--version'] },
  snapserver: { packages: ['snapserver'], binary: 'snapserver', versionArgs: ['--version'] },
  snapclient: { packages: ['snapclient'], binary: 'snapclient', versionArgs: ['--version'] },
};

const COMPONENT_TARGETS = Object.keys(COMPONENTS) as ComponentTarget[];

const DOWNLOAD_DIR = '/tmp/beatnik-update';

const tail = (text: string) => text.trim().slice(-MAX_OUTPUT_CHARS);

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
  async start(request: UpdateRequest, options: UpdateOptions = DEFAULT_UPDATE_OPTIONS): Promise<UpdateTarget[]> {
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
    void this.runSequence(targets, options);
    return targets;
  }

  private async assertAvailable(target: UpdateTarget): Promise<void> {
    if (target === 'controller') return; // Docker only needs the container, not a directory

    const packageName = DEB_TARGETS[target]?.packageName ?? APT_TARGETS[target]?.packageName;
    if (packageName && !(await this.getInstalledVersion(packageName))) {
      throw new UpdateError(`Cannot update ${target}: package ${packageName} is not installed`, 404);
    }
  }

  private async runSequence(targets: UpdateTarget[], options: UpdateOptions): Promise<void> {
    try {
      for (const target of targets) {
        const ok = await this.runTarget(target, options);
        if (!ok) break;
      }
    } finally {
      this.busy = false;
    }
  }

  private async runTarget(target: UpdateTarget, options: UpdateOptions): Promise<boolean> {
    const status: UpdateStatus = {
      target,
      state: 'running',
      startedAt: new Date().toISOString(),
      ...(DEB_TARGETS[target] ? { prerelease: options.prerelease } : {}),
    };
    this.statuses.set(target, status);

    try {
      const result = await this.execute(target, options);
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

  private async execute(target: UpdateTarget, options: UpdateOptions): Promise<{ message: string; output?: string }> {
    switch (target) {
      case 'bleno':
      case 'api':
        return this.updateDeb(target, options.prerelease);
      case 'controller':
        return this.updateController();
      case 'raspotify':
        return this.updateApt(target);
    }
  }

  /** Runs apt-get non-interactively with root privileges (via sudo when not already root). */
  private async apt(args: string[]) {
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const sudo = isRoot ? [] : ['sudo', '-n'];
    const [file, ...prefix] = [...sudo, 'env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get'];
    return execFileAsync(file, [...prefix, ...args], {
      timeout: UPDATE_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
    });
  }

  /** Runs docker with root privileges (via sudo when not already root). */
  private async docker(args: string[], cwd?: string) {
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const [file, fileArgs] = isRoot ? ['docker', args] : ['sudo', ['-n', 'docker', ...args]];
    return execFileAsync(file, fileArgs, {
      cwd,
      timeout: UPDATE_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
    });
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
   * Installed versions of the API, bleno, raspotify (Debian packages), the controller (Docker image)
   * and the audio components (CamillaDSP, Shairport Sync, librespot, Snapserver, Snapclient).
   */
  async getVersions(): Promise<VersionInfo[]> {
    return Promise.all([
      ...UPDATE_TARGETS.map((target) => this.getVersion(target)),
      ...COMPONENT_TARGETS.map((target) => this.getComponentVersion(target)),
    ]);
  }

  private async getVersion(target: UpdateTarget): Promise<VersionInfo> {
    const packageName = DEB_TARGETS[target]?.packageName ?? APT_TARGETS[target]?.packageName;
    if (packageName) {
      let version = await this.getInstalledVersion(packageName);
      if (!version && target === 'api') {
        // Not installed as a package (e.g. source install): use package.json
        version = await this.getPackageJsonVersion();
      }
      return { target, installed: version !== null, version, updatable: true };
    }
    return this.getControllerVersion();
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

  private async getArchitecture(): Promise<string> {
    const { stdout } = await execFileAsync('dpkg', ['--print-architecture']);
    return stdout.trim();
  }

  /**
   * Finds the newest release and the .deb asset matching this device's architecture.
   * By default this is GitHub's "latest" release, which excludes pre-releases and drafts
   * (the release workflow publishes every build as a pre-release; promoting it is manual).
   * With `prerelease` the highest version among all published releases is used instead, so
   * a promoted release that is newer than every pre-release still wins.
   */
  private async getLatestDeb(
    target: DebTarget,
    prerelease: boolean
  ): Promise<{ version: string; name: string; url: string; prerelease: boolean }> {
    const url = prerelease
      ? `https://api.github.com/repos/${target.repo}/releases?per_page=30`
      : `https://api.github.com/repos/${target.repo}/releases/latest`;
    const response = await fetch(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'beatnik-hardware-api' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`GitHub release lookup failed (HTTP ${response.status})`);
    }

    const body = (await response.json()) as GitHubRelease | GitHubRelease[];
    const candidates = (Array.isArray(body) ? body : [body]).filter((r) => !r.draft);
    const release = candidates.sort((a, b) => compareVersions(b.tag_name, a.tag_name))[0];
    if (!release) {
      throw new Error(`No published release found for ${target.repo}`);
    }
    const version = release.tag_name.replace(/^v/, '');
    const arch = await this.getArchitecture();
    const asset = release.assets.find(
      (a) => a.name.startsWith(`${target.packageName}_`) && (a.name.endsWith(`_${arch}.deb`) || a.name.endsWith('_all.deb'))
    );
    if (!asset) {
      throw new Error(`No ${target.packageName} .deb for ${arch} found in release ${release.tag_name}`);
    }
    return { version, name: asset.name, url: asset.browser_download_url, prerelease: release.prerelease };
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
   * Downloads the latest release .deb and installs it with apt, which upgrades the
   * package in place and restarts its service (same as the manual update guides).
   */
  private async updateDeb(target: UpdateTarget, prerelease: boolean) {
    const deb = DEB_TARGETS[target]!;
    const installed = await this.getInstalledVersion(deb.packageName);
    const latest = await this.getLatestDeb(deb, prerelease);
    const label = latest.prerelease ? `pre-release ${latest.version}` : latest.version;

    if (installed === latest.version) {
      return { message: `${deb.packageName} is already up to date (${label})` };
    }
    // apt refuses downgrades; typically a device on a pre-release asked for the promoted release
    if (installed && compareVersions(installed, latest.version) > 0) {
      return {
        message: `${deb.packageName} ${installed} is newer than the ${prerelease ? 'newest' : 'latest promoted'} release (${label}), nothing to do`,
      };
    }

    const filePath = await this.download(latest.url, latest.name);
    const aptArgs = [
      'install', '-y',
      '-o', 'Dpkg::Options::=--force-confold', // keep locally edited service files, no prompt
      filePath,
    ];
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const sudo = isRoot ? [] : ['sudo', '-n'];

    if (deb.detached) {
      // Own systemd unit so apt survives the restart of this service
      const unit = `beatnik-api-update-${Date.now()}`;
      const [file, ...prefix] = [...sudo, 'systemd-run'];
      await execFileAsync(
        file,
        [...prefix, `--unit=${unit}`, '--collect', '--setenv=DEBIAN_FRONTEND=noninteractive', 'apt-get', ...aptArgs],
        { timeout: 30_000 }
      );
      return {
        message: `Updating ${deb.packageName} ${installed} -> ${label}. The service will restart shortly.`,
        output: `Running as systemd unit ${unit}. Follow with: journalctl -u ${unit}`,
      };
    }

    const { stdout, stderr } = await this.apt(aptArgs);
    return {
      message: `${deb.packageName} updated ${installed} -> ${label}`,
      output: tail(`${stdout}\n${stderr}`),
    };
  }

  /**
   * Refreshes the package's apt repository and upgrades it in place with apt, which
   * restarts its service (same as the vendor's install instructions).
   */
  private async updateApt(target: UpdateTarget) {
    const { packageName, sourceList } = APT_TARGETS[target]!;
    const installed = await this.getInstalledVersion(packageName);

    // Refresh only the package's own repository when its source list exists: a full
    // `apt-get update` is slower and fails when any other repository is unreachable
    const hasSourceList = await fs.access(sourceList).then(() => true, () => false);
    const update = await this.apt(
      hasSourceList
        ? ['update', '-o', `Dir::Etc::sourcelist=${sourceList}`, '-o', 'Dir::Etc::sourceparts=-', '-o', 'APT::Get::List-Cleanup=0']
        : ['update']
    );
    const install = await this.apt([
      'install', '-y', '--only-upgrade',
      '-o', 'Dpkg::Options::=--force-confold', // keep the locally edited /etc/raspotify/conf, no prompt
      packageName,
    ]);

    const current = await this.getInstalledVersion(packageName);
    return {
      message: current === installed
        ? `${packageName} is already up to date (${installed})`
        : `${packageName} updated ${installed} -> ${current}`,
      output: tail(`${update.stdout}\n${update.stderr}\n${install.stdout}\n${install.stderr}`),
    };
  }
}

export const updateService = new UpdateService();
