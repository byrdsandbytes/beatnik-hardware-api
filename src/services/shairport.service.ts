import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/**
 * Shairport Sync configuration used by the AirPlay sources of Snapserver.
 *
 * Snapserver starts its own Shairport Sync instances (one per `airplay://` source in
 * snapserver.conf) with `-c /etc/shairport-snapcast.conf`, so this file, not the package's
 * /etc/shairport-sync.conf, is what applies on a Beatnik server. The instances inherit the
 * `stdout` backend from Snapserver, so only the `general` group matters here; `alsa` and the
 * other backend groups are never read by them.
 *
 * The file is in libconfig format. Only the `general` group is edited; everything else in the
 * file (other groups, unknown settings, comments) is left as it is.
 */
export const SHAIRPORT_CONFIG_PATH = process.env.SHAIRPORT_CONFIG_PATH || '/etc/shairport-snapcast.conf';

const GROUP = 'general';

export type ShairportValue = string | number;
export type ShairportSettings = Record<string, ShairportValue>;

type SettingSpec =
  | { type: 'enum'; values: readonly string[]; description: string }
  | { type: 'int'; min?: number; max?: number; description: string }
  | { type: 'float'; min?: number; max?: number; description: string };

/**
 * Settings of the `general` group that may be set through the API, with the constraints
 * documented in Shairport Sync's sample configuration (scripts/shairport-sync.conf, 5.8.x).
 * Anything else in the group is preserved but cannot be changed.
 */
export const SHAIRPORT_SETTINGS: Record<string, SettingSpec> = {
  ignore_volume_control: {
    type: 'enum', values: ['yes', 'no'],
    description: '"yes" plays at 100% regardless of the sender\'s volume (volume is then handled by Snapcast), "no" lets the sender\'s volume control attenuate the stream'
  },
  volume_control_profile: {
    type: 'enum', values: ['standard', 'flat', 'dasl_tapered'],
    description: 'How the AirPlay volume (-30..0) maps to the attenuation'
  },
  volume_range_db: {
    type: 'int', min: 30, max: 150,
    description: 'Range in dB between maximum and minimum volume'
  },
  volume_max_db: {
    type: 'float', min: -96.2, max: 0,
    description: 'Maximum volume in dB of the software attenuator (0.0 = no attenuation)'
  },
  default_airplay_volume: {
    type: 'float', min: -30, max: 0,
    description: 'Suggested AirPlay volume after a reset'
  },
  interpolation: {
    type: 'enum', values: ['auto', 'basic', 'soxr', 'vernier'],
    description: 'How frames are added or removed to keep in sync'
  },
  playback_mode: {
    type: 'enum', values: ['stereo', 'mono', 'reverse stereo', 'both left', 'both right'],
    description: 'Channel handling of the stream'
  },
  drift_tolerance_in_seconds: {
    type: 'float', min: 0,
    description: 'Timing error tolerated before it is corrected'
  },
  resync_threshold_in_seconds: {
    type: 'float', min: 0,
    description: 'Sync error that triggers a full resynchronisation, 0 disables it'
  },
  audio_backend_latency_offset_in_seconds: {
    type: 'float', min: -10, max: 10,
    description: 'Fixed offset added to the requested latency'
  },
  audio_backend_buffer_desired_length_in_seconds: {
    type: 'float', min: 0,
    description: 'Buffer kept in the output backend (Snapserver pipe)'
  }
};

export class ShairportConfigError extends Error {
  constructor(message: string, public statusCode: number) {
    super(message);
  }
}

// `name = value;` or `name : value,` once the trailing comment is cut off
const SETTING_LINE = /^(\s*)([A-Za-z_][A-Za-z0-9_-]*)\s*[=:]\s*(\S.*?)\s*[;,]?\s*$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;

interface SettingLine {
  indent: string;
  key: string;
  raw: string;
  // Trailing `//` or `#` comment, empty if none
  comment: string;
}

/** Parses a `key = value;` line; comment lines and group headers yield null. */
function parseSettingLine(line: string): SettingLine | null {
  const code = stripComment(line);
  const match = code.match(SETTING_LINE);
  if (!match || match[3] === '{') return null;
  return { indent: match[1], key: match[2], raw: match[3], comment: line.slice(code.length).trim() };
}

interface GroupLocation {
  // Index of the line holding the group's opening `{`
  open: number;
  // Index of the line holding the group's closing `}`
  close: number;
}

/**
 * Finds the `general = { ... }` group. The `{` may sit on the same line as the name or on
 * the next one; nested groups are skipped by counting braces.
 */
function findGroup(lines: string[], group: string): GroupLocation | null {
  const header = new RegExp(`^\\s*${group}\\s*[=:]\\s*(\\{)?\\s*$`);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(header);
    if (!match) continue;
    let open = i;
    if (!match[1]) {
      open = i + 1;
      while (open < lines.length && lines[open].trim() === '') open++;
      if (open >= lines.length || !lines[open].trim().startsWith('{')) return null;
    }
    let depth = 0;
    for (let j = open; j < lines.length; j++) {
      const code = stripComment(lines[j]);
      for (const ch of code) {
        if (ch === '{') depth++;
        if (ch === '}' && --depth === 0) return { open, close: j };
      }
    }
    return null;
  }
  return null;
}

function stripComment(line: string): string {
  // Strings may contain // or #, so only cut comments outside quotes
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && line[i - 1] !== '\\') inString = !inString;
    if (inString) continue;
    if (ch === '#' || (ch === '/' && line[i + 1] === '/')) return line.slice(0, i);
  }
  return line;
}

function parseValue(raw: string): ShairportValue {
  const quoted = raw.match(/^"(.*)"$/);
  if (quoted) return quoted[1].replace(/\\"/g, '"');
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(raw)) return Number(raw);
  // Booleans, hex, lists: hand back as written
  return raw;
}

function formatValue(key: string, value: ShairportValue): string {
  if (typeof value === 'string') return `"${value.replace(/"/g, '\\"')}"`;
  const spec = SHAIRPORT_SETTINGS[key];
  // Shairport Sync reads some settings as floats only when they contain a decimal point
  if (spec?.type === 'float' && Number.isInteger(value)) return `${value}.0`;
  return String(value);
}

/**
 * Validates one setting. `null` removes the setting from the file (Shairport Sync then uses
 * its built-in default) and is allowed for any key, so stale settings can be cleaned up.
 */
export function validateSetting(key: string, value: unknown): ShairportValue | null {
  if (!IDENTIFIER.test(key)) {
    throw new ShairportConfigError(`Invalid setting name "${key}"`, 400);
  }
  if (value === null) return null;

  const spec = SHAIRPORT_SETTINGS[key];
  if (!spec) {
    throw new ShairportConfigError(
      `Setting "${key}" cannot be changed through the API. Allowed: ${Object.keys(SHAIRPORT_SETTINGS).join(', ')}`,
      400
    );
  }

  if (spec.type === 'enum') {
    if (typeof value !== 'string' || !spec.values.includes(value)) {
      throw new ShairportConfigError(`"${key}" must be one of: ${spec.values.map(v => `"${v}"`).join(', ')}`, 400);
    }
    return value;
  }

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ShairportConfigError(`"${key}" must be a number`, 400);
  }
  if (spec.type === 'int' && !Number.isInteger(value)) {
    throw new ShairportConfigError(`"${key}" must be an integer`, 400);
  }
  if (spec.min !== undefined && value < spec.min) {
    throw new ShairportConfigError(`"${key}" must be at least ${spec.min}`, 400);
  }
  if (spec.max !== undefined && value > spec.max) {
    throw new ShairportConfigError(`"${key}" must be at most ${spec.max}`, 400);
  }
  return value;
}

export class ShairportService {
  constructor(private readonly configPath: string = SHAIRPORT_CONFIG_PATH) {}

  private async readLines(): Promise<string[] | null> {
    try {
      const content = await fs.readFile(this.configPath, 'utf-8');
      return content.split('\n');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /**
   * Current settings of the `general` group. A missing file yields no settings: Shairport
   * Sync then runs with its defaults.
   */
  async getSettings(): Promise<{ exists: boolean; settings: ShairportSettings }> {
    const lines = await this.readLines();
    if (!lines) return { exists: false, settings: {} };

    const group = findGroup(lines, GROUP);
    if (!group) {
      // Make sure a broken file is reported rather than silently treated as empty
      if (lines.some(l => stripComment(l).trim() !== '')) {
        const hasGroup = lines.some(l => new RegExp(`^\\s*${GROUP}\\s*[=:]`).test(l));
        if (hasGroup) {
          throw new ShairportConfigError(`Could not parse the "${GROUP}" group in ${this.configPath}`, 500);
        }
      }
      return { exists: true, settings: {} };
    }

    const settings: ShairportSettings = {};
    for (let i = group.open + 1; i < group.close; i++) {
      const setting = parseSettingLine(lines[i]);
      if (!setting) continue;
      settings[setting.key] = parseValue(setting.raw);
    }
    return { exists: true, settings };
  }

  /**
   * Merges `changes` into the `general` group: existing settings are rewritten in place
   * (keeping their comment), new ones are appended to the group, `null` removes a setting.
   * The rest of the file is untouched. Nothing is written if validation fails.
   */
  async updateSettings(changes: Record<string, unknown>): Promise<ShairportSettings> {
    const keys = Object.keys(changes);
    if (keys.length === 0) {
      throw new ShairportConfigError('No settings given', 400);
    }
    const validated = new Map<string, ShairportValue | null>();
    for (const key of keys) {
      validated.set(key, validateSetting(key, changes[key]));
    }

    let lines = (await this.readLines()) ?? [];
    let group = findGroup(lines, GROUP);
    if (!group) {
      if (lines.some(l => new RegExp(`^\\s*${GROUP}\\s*[=:]`).test(l))) {
        throw new ShairportConfigError(`Could not parse the "${GROUP}" group in ${this.configPath}`, 500);
      }
      // Drop trailing blank lines, then append an empty group
      while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
      if (lines.length) lines.push('');
      lines.push(`${GROUP} =`, '{', '};');
      group = findGroup(lines, GROUP)!;
    }

    const remaining = new Map(validated);
    const interior: string[] = [];
    for (let i = group.open + 1; i < group.close; i++) {
      const line = lines[i];
      const setting = parseSettingLine(line);
      if (!setting || !remaining.has(setting.key)) {
        interior.push(line);
        continue;
      }
      const { indent, key, comment } = setting;
      const value = remaining.get(key)!;
      remaining.delete(key);
      if (value === null) continue;
      interior.push(`${indent}${key} = ${formatValue(key, value)};${comment ? ' ' + comment : ''}`);
    }

    // Settings not yet in the group go in front of its closing brace, indented like the others
    const indent = indentOf(lines, group) ?? '  ';
    for (const [key, value] of remaining) {
      if (value === null) continue;
      interior.push(`${indent}${key} = ${formatValue(key, value)};`);
    }

    const updated = [...lines.slice(0, group.open + 1), ...interior, ...lines.slice(group.close)];
    await this.write(updated.join('\n'));
    return (await this.getSettings()).settings;
  }

  private async write(content: string): Promise<void> {
    const tmp = `${this.configPath}.tmp`;
    await fs.mkdir(path.dirname(this.configPath), { recursive: true });
    await fs.writeFile(tmp, content.endsWith('\n') ? content : content + '\n', { encoding: 'utf-8', mode: 0o644 });
    await fs.rename(tmp, this.configPath);
  }

  /**
   * Shairport Sync is a child process of Snapserver, so a config change takes effect when
   * Snapserver restarts. `try-restart` leaves a stopped Snapserver (client-only device) alone.
   * Returns whether Snapserver was running and got restarted.
   */
  async applyToSnapserver(): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync('systemctl', ['is-active', 'snapserver']);
      if (stdout.trim() !== 'active') return false;
    } catch {
      return false;
    }
    await execFileAsync('sudo', ['systemctl', 'try-restart', 'snapserver']);
    return true;
  }
}

/** Indentation of the first setting in the group, so new lines match the file's style. */
function indentOf(lines: string[], group: GroupLocation): string | null {
  for (let i = group.open + 1; i < group.close; i++) {
    const setting = parseSettingLine(lines[i]);
    if (setting) return setting.indent;
  }
  return null;
}

export const shairportService = new ShairportService();
