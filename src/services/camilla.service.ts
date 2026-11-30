import fs from 'fs/promises';
import { constants as fsConstants } from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import { exec } from 'child_process';
import { promisify } from 'util';
import { SUPPORTED_HATS } from '../types/hats';

// Configs shipped with this project (<install dir>/camilladsp); copied into CAMILLA_HOME on start
const BUNDLED_CAMILLA_DIR = path.resolve(__dirname, '../../camilladsp');
// Writable runtime location of the CamillaDSP configs
const CAMILLA_HOME = process.env.CAMILLA_HOME || '/var/lib/beatnik-hardware-api/camilladsp';

const CAMILLA_CONFIG_DIR = process.env.CAMILLA_CONFIG_DIR || path.join(CAMILLA_HOME, 'configs');
const CAMILLA_CONFIG_PATH = process.env.CAMILLA_CONFIG_PATH || path.join(CAMILLA_CONFIG_DIR, 'client_config.yml');
const CAMILLA_SERVICE_NAME = process.env.CAMILLA_SERVICE_NAME || 'camilladsp';

// Second CamillaDSP instance used as preamp (e.g. vinyl line-in) in front of Snapcast
const PREAMP_CONFIG_DIR = process.env.CAMILLA_PREAMP_CONFIG_DIR || path.join(CAMILLA_HOME, 'preamp');
const PREAMP_CONFIG_PATH = process.env.CAMILLA_PREAMP_CONFIG_PATH || path.join(PREAMP_CONFIG_DIR, 'client_config.yml');
const PREAMP_SERVICE_NAME = process.env.CAMILLA_PREAMP_SERVICE_NAME || 'camilladsp-preamp';
const execAsync = promisify(exec);

async function copyMissing(sourceDir: string, targetDir: string): Promise<void> {
    await fs.mkdir(targetDir, { recursive: true });
    const entries = await fs.readdir(sourceDir, { withFileTypes: true });

    for (const entry of entries) {
        const source = path.join(sourceDir, entry.name);
        const target = path.join(targetDir, entry.name);

        if (entry.isDirectory()) {
            await copyMissing(source, target);
            continue;
        }

        try {
            // COPYFILE_EXCL keeps user-modified configs and symlinks untouched
            await fs.copyFile(source, target, fsConstants.COPYFILE_EXCL);
        } catch (error: any) {
            if (error.code !== 'EEXIST') throw error;
        }
    }
}

/**
 * Seeds the runtime config directories with the bundled configs.
 * Existing files are never overwritten, so user changes survive updates.
 */
export async function seedCamillaConfigs(): Promise<void> {
    const targets: Array<[string, string]> = [
        ['configs', CAMILLA_CONFIG_DIR],
        ['preamp', PREAMP_CONFIG_DIR],
        ['coeffs', path.join(CAMILLA_HOME, 'coeffs')],
    ];

    for (const [name, target] of targets) {
        await copyMissing(path.join(BUNDLED_CAMILLA_DIR, name), target);
    }
}

export interface CamillaInstanceOptions {
    configDir: string;
    configPath: string;
    serviceName: string;
}

export const MAIN_CAMILLA_OPTIONS: CamillaInstanceOptions = {
    configDir: CAMILLA_CONFIG_DIR,
    configPath: CAMILLA_CONFIG_PATH,
    serviceName: CAMILLA_SERVICE_NAME,
};

export const PREAMP_CAMILLA_OPTIONS: CamillaInstanceOptions = {
    configDir: PREAMP_CONFIG_DIR,
    configPath: PREAMP_CONFIG_PATH,
    serviceName: PREAMP_SERVICE_NAME,
};

export class CamillaService {
    private readonly configDir: string;
    private readonly configPath: string;
    private readonly serviceName: string;
    private readonly activeConfigFileName: string;

    constructor(options: CamillaInstanceOptions = MAIN_CAMILLA_OPTIONS) {
        this.configDir = options.configDir;
        this.configPath = options.configPath;
        this.serviceName = options.serviceName;
        this.activeConfigFileName = path.basename(options.configPath);
    }

    async restartService(): Promise<void> {
        try {
            await execAsync(`sudo systemctl restart ${this.serviceName}`);
        } catch (error) {
            console.error(`Failed to restart ${this.serviceName} service:`, error);
            throw new Error('Failed to restart CamillaDSP service');
        }
    }

    private validateConfigFileName(fileName: string): string {
        const trimmedFileName = fileName?.trim();
        if (!trimmedFileName) {
            throw new Error('Config file name is required');
        }

        const normalizedFileName = path.basename(trimmedFileName);
        if (normalizedFileName !== trimmedFileName) {
            throw new Error('Invalid config file name');
        }

        const extension = path.extname(normalizedFileName).toLowerCase();
        if (extension !== '.yml' && extension !== '.yaml') {
            throw new Error('Only .yml or .yaml files are allowed');
        }

        if (normalizedFileName === this.activeConfigFileName) {
            throw new Error(`${this.activeConfigFileName} cannot be selected as source config`);
        }

        return normalizedFileName;
    }

    async listAvailableConfigs(): Promise<string[]> {
        const entries = await fs.readdir(this.configDir, { withFileTypes: true });

        return entries
            .filter((entry) => entry.isFile() || entry.isSymbolicLink())
            .map((entry) => entry.name)
            .filter((fileName) => {
                const extension = path.extname(fileName).toLowerCase();
                return extension === '.yml' || extension === '.yaml';
            })
            .filter((fileName) => fileName !== this.activeConfigFileName)
            .sort((left, right) => left.localeCompare(right));
    }

    async getDefaultConfig(): Promise<string> {
        const currentConfigStat = await fs.lstat(this.configPath);

        if (currentConfigStat.isSymbolicLink()) {
            const linkTarget = await fs.readlink(this.configPath);
            return path.basename(linkTarget);
        }

        return path.basename(this.configPath);
    }

    async setDefaultConfig(fileName: string, hatId?: string): Promise<void> {
        const safeFileName = this.validateConfigFileName(fileName);
        const targetPath = path.resolve(this.configDir, safeFileName);
        const configDirPath = path.resolve(this.configDir) + path.sep;

        if (!targetPath.startsWith(configDirPath)) {
            throw new Error('Selected config path is outside of config directory');
        }

        const targetConfigStat = await fs.stat(targetPath);
        if (!targetConfigStat.isFile()) {
            throw new Error('Selected config is not a file');
        }

        const temporaryLinkPath = `${this.configPath}.tmp`;

        try {
            await fs.unlink(temporaryLinkPath);
        } catch {
            // ignore if temporary link does not exist
        }

        await fs.symlink(targetPath, temporaryLinkPath);
        await fs.rename(temporaryLinkPath, this.configPath);

        if (hatId) {
            await this.updateConfig(hatId);
        }
    }

    /**
     * USB DACs get an ALSA card index that depends on enumeration order (Headphones,
     * HDMI, Loopback, ...), so a fixed "hw:1,0" often points at the wrong card.
     * Look up the USB-Audio card by its stable ALSA id instead.
     */
    private async resolvePlaybackDevice(hatId: string, fallback: string): Promise<string> {
        if (hatId !== 'usb-dac') return fallback;

        try {
            const cards = await fs.readFile('/proc/asound/cards', 'utf-8');
            // e.g. " 2 [Device         ]: USB-Audio - USB Audio Device"
            const match = cards.match(/^\s*\d+\s+\[([^\]\s]+)\s*\]:\s*USB-Audio/m);
            if (match) {
                return `plughw:CARD=${match[1]},DEV=0`;
            }
            console.warn('[Camilla] No USB-Audio card found in /proc/asound/cards, using fallback device');
        } catch (error) {
            console.warn('[Camilla] Could not read /proc/asound/cards, using fallback device:', error);
        }
        return fallback;
    }

    /**
     * Patched die camilladsp.yml um das richtige Ausgabegerät zu setzen.
     * Behält alle Filter/Mixer Einstellungen bei.
     */
    async updateConfig(hatId: string): Promise<void> {
        const targetHat = SUPPORTED_HATS[hatId];
        if (!targetHat) throw new Error('Invalid HAT ID');

        try {
            const fileContent = await fs.readFile(this.configPath, 'utf-8');
            const config = yaml.load(fileContent) as any;

            // Ensure devices structure exists
            if (!config.devices) config.devices = {};
            if (!config.devices.playback) config.devices.playback = {};

            const playbackDevice = await this.resolvePlaybackDevice(hatId, targetHat.camilla.device);

            // Update hardware parameters in devices.playback (correct location)
            config.devices.playback.device = playbackDevice;
            config.devices.playback.format = targetHat.camilla.format;

            // Remove incorrect top-level playback if it exists (cleanup from previous bug)
            if (config.playback) delete config.playback;

            if (targetHat.camilla.channels) {
                config.devices.playback.channels = targetHat.camilla.channels;
            }

            // YAML schreiben (mit breitem Limit um Umbrüche zu vermeiden)
            const newYaml = yaml.dump(config, { lineWidth: -1 });
            await fs.writeFile(this.configPath, newYaml, 'utf-8');

            console.log(`CamillaDSP updated for HAT: ${hatId} -> Device: ${playbackDevice}`);

        } catch (error) {
            console.error('Fehler beim Update der CamillaDSP Config:', error);
            throw new Error('Failed to update CamillaDSP config');
        }
    }
}