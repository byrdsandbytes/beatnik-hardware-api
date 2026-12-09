import os from 'os';
import { exec } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import { updateService, VersionInfo } from './update.service';

const execAsync = promisify(exec);

export interface NetworkQuality {
  interface: string;
  ssid: string | null;
  band: '2.4GHz' | '5GHz' | '6GHz' | null;
  frequency: number | null; // MHz
  linkQuality: number | null; // percentage, 0-100
  signalLevel: number | null; // dBm
  noiseLevel: number | null; // dBm
}

export interface SystemInfo {
  hostname: string;
  ipAddresses: string[];
  totalRam: number;
  freeRam: number;
  temperature: number | null;
  os: string;
  macAddress: string | null;
  storageType: string | null;
  model: string;
  networkQuality: NetworkQuality | null;
  // Same as GET /update/versions
  versions: VersionInfo[];
}

/**
 * Helper to get IP addresses and MAC address of non-internal network interfaces
 */
function getNetworkInfo(): { ipAddresses: string[]; macAddress: string | null } {
  const interfaces = os.networkInterfaces();
  const ipAddresses: string[] = [];
  let macAddress: string | null = null;
  
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name] || []) {
      if (!net.internal && net.family === 'IPv4') {
        ipAddresses.push(net.address);
        if (!macAddress && net.mac && net.mac !== '00:00:00:00:00:00') {
          macAddress = net.mac;
        }
      }
    }
  }
  return { ipAddresses, macAddress };
}

/**
 * Helper to get storage space and type information
 */
async function getStorageInfo(): Promise<string | null> {
  let type: string | null = null;

  try {
    const typeStr = await fs.readFile('/sys/class/block/mmcblk0/device/type', 'utf8');
    const name = await fs.readFile('/sys/class/block/mmcblk0/device/name', 'utf8');
    type = `${typeStr.trim()} (${name.trim()})`;
  } catch (e) {
    try {
      const model = await fs.readFile('/sys/class/block/nvme0n1/device/model', 'utf8');
      type = `NVMe (${model.trim()})`;
    } catch (e) {
      try {
        const { stdout: lsblkOut } = await execAsync('lsblk -d -o NAME,MODEL | grep -E "sda|nvme" | head -1');
        if (lsblkOut.trim()) {
          type = lsblkOut.trim().split(/\\s+/).slice(1).join(' ').trim() || 'Unknown';
        }
      } catch (e) {
        // Ignore lsblk errors
      }
    }
  }

  return type;
}

/**
 * Helper to get the CPU temperature
 */
async function getTemperature(): Promise<number | null> {
  try {
    // Common path for CPU temp on Raspberry Pi
    const tempString = await fs.readFile('/sys/class/thermal/thermal_zone0/temp', 'utf8');
    return parseInt(tempString.trim(), 10) / 1000; // millidegrees to degrees
  } catch (e) {
    // Ignore if not running on supported hardware
    return null;
  }
}

/**
 * Helper to get Raspberry Pi model information
 */
export async function getPiModel(): Promise<string> {
  try {
    // Try to read device tree model (standard on Pi)
    const modelPath = '/proc/device-tree/model';
    const content = await fs.readFile(modelPath, 'utf8');
    // Remove null terminator
    return content.replace(/\0/g, '').trim();
  } catch (e) {
    // Ignore errors
  }
  return 'Unknown Device';
}

/**
 * Helper to get OS name from /etc/os-release
 */
async function getOsInfo(): Promise<string> {
  try {
    const osRelease = await fs.readFile('/etc/os-release', 'utf8');
    const match = osRelease.match(/^PRETTY_NAME="(.*)"$/m);
    if (match && match[1]) {
      return match[1];
    }
  } catch (e) {
    // Ignore errors and fall back to Node.js os module
  }
  return `${os.type()} ${os.release()}`;
}

/**
 * Helper to format RAM in MB (numeric)
 */
function getRamInMB(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}

/**
 * Helper to get the currently associated WiFi SSID via nmcli
 */
async function getSsid(): Promise<string | null> {
  try {
    const { stdout } = await execAsync('nmcli -t -f active,ssid dev wifi');
    const activeLine = stdout.split('\n').find((line) => line.startsWith('yes:'));
    if (!activeLine) return null;
    const ssid = activeLine.slice('yes:'.length).trim();
    return ssid || null;
  } catch (e) {
    // nmcli not available, or no active WiFi connection
    return null;
  }
}

/**
 * Helper to get the currently associated WiFi frequency (MHz) via nmcli
 */
async function getFrequency(): Promise<number | null> {
  try {
    const { stdout } = await execAsync('nmcli -t -f active,freq dev wifi');
    const activeLine = stdout.split('\n').find((line) => line.startsWith('yes:'));
    if (!activeLine) return null;
    const freqStr = activeLine.slice('yes:'.length).trim();
    const freq = parseInt(freqStr, 10);
    return Number.isFinite(freq) ? freq : null;
  } catch (e) {
    // nmcli not available, or no active WiFi connection
    return null;
  }
}

/**
 * Helper to map a WiFi frequency (MHz) to its band
 */
function getBandFromFrequency(freq: number | null): NetworkQuality['band'] {
  if (freq === null) return null;
  if (freq >= 2400 && freq < 2500) return '2.4GHz';
  if (freq >= 5000 && freq < 5900) return '5GHz';
  if (freq >= 5900 && freq < 7200) return '6GHz';
  return null;
}

/**
 * Helper to get WiFi link quality/signal from /proc/net/wireless (Linux only)
 */
async function getNetworkQuality(): Promise<NetworkQuality | null> {
  try {
    const wireless = await fs.readFile('/proc/net/wireless', 'utf8');
    const lines = wireless.trim().split('\n').slice(2); // skip the two header rows
    if (lines.length === 0 || !lines[0].trim()) return null;

    const parts = lines[0].replace(':', ' ').trim().split(/\s+/);
    const [iface, , qualityStr, levelStr, noiseStr] = parts;
    const rawQuality = parseFloat(qualityStr);
    const signalLevel = parseFloat(levelStr);
    const noiseLevel = parseFloat(noiseStr);
    const ssid = await getSsid();
    const frequency = await getFrequency();

    // Link quality is conventionally reported on a 0-70 scale
    const linkQuality = Number.isFinite(rawQuality)
      ? Math.min(100, Math.round((rawQuality / 70) * 100))
      : null;

    return {
      interface: iface,
      ssid,
      band: getBandFromFrequency(frequency),
      frequency,
      linkQuality,
      signalLevel: Number.isFinite(signalLevel) ? signalLevel : null,
      noiseLevel: Number.isFinite(noiseLevel) ? noiseLevel : null,
    };
  } catch (e) {
    // Not connected via WiFi, or not running on Linux
    return null;
  }
}

export class SystemService {
  async getInfo(): Promise<SystemInfo> {
    const { ipAddresses, macAddress } = getNetworkInfo();
    const storageType = await getStorageInfo();
    const temperature = await getTemperature();
    const model = await getPiModel();
    const osInfo = await getOsInfo();
    const networkQuality = await getNetworkQuality();
    const versions = await updateService.getVersions();

    return {
      hostname: os.hostname(),
      ipAddresses,
      totalRam: getRamInMB(os.totalmem()),
      freeRam: getRamInMB(os.freemem()),
      temperature,
      os: osInfo,
      macAddress,
      storageType,
      model,
      networkQuality,
      versions,
    };
  }

  async reboot(): Promise<void> {
    await execAsync('sudo reboot');
  }
}

export const systemService = new SystemService();
