import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import yaml from 'js-yaml';
import { checkCamillaConfig, getCamillaBinary } from './camilla-binary';
import {
  CAMILLA_HOME,
  CamillaInstanceOptions,
  CamillaService,
  MAIN_CAMILLA_OPTIONS,
  PREAMP_CAMILLA_OPTIONS,
  seedCamillaConfigs,
} from './camilla.service';
import { ConfigService } from './config.service';

/**
 * Migration of CamillaDSP configs from the v2 format to the v4 format.
 * See docs/CAMILLADSP_V4_CONCEPT.md for the background.
 */

// v4 renamed the sample formats and dropped the old names (v4.0.0)
export const FORMAT_RENAMES: Record<string, string> = {
  S16LE: 'S16_LE',
  S24LE3: 'S24_3_LE',
  S24LE: 'S24_4_RJ_LE',
  S32LE: 'S32_LE',
  FLOAT32LE: 'F32_LE',
  FLOAT64LE: 'F64_LE',
};

const OLD_FORMATS = Object.keys(FORMAT_RENAMES).join('|');
const FORMAT_LINE = new RegExp(`^(\\s*(?:-\\s+)?format:\\s*)(["']?)(${OLD_FORMATS})\\2(\\s*(?:#.*)?)$`);
// Filter pipeline steps: `channel: 0` became `channels: [0]` (v3.0.0)
const CHANNEL_LINE = /^(\s*(?:-\s+)?)channel:(\s*)(\d+)(\s*(?:#.*)?)$/;
const PIPELINE_START = /^pipeline:\s*(?:#.*)?$/;
// A top-level key (not indented, not a comment, not a `- ` sequence item) ends the pipeline block
const TOP_LEVEL_KEY = /^[^\s#-]/;

export interface TextMigrationResult {
  text: string;
  changed: boolean;
}

/**
 * Rewrites a v2 config as v4. Works on the text so comments and layout are kept, and only
 * falls back to re-serializing the YAML (which drops comments) for shapes the line-based
 * rewrite does not cover, such as flow-style pipeline steps. Already migrated configs are
 * returned unchanged.
 */
export function migrateConfigText(original: string): TextMigrationResult {
  const lines = original.split('\n');
  let inPipeline = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (PIPELINE_START.test(line)) {
      inPipeline = true;
      continue;
    }
    if (inPipeline && TOP_LEVEL_KEY.test(line)) {
      inPipeline = false;
    }

    lines[i] = line.replace(FORMAT_LINE, (_m, prefix, quote, format, rest) =>
      `${prefix}${quote}${FORMAT_RENAMES[format]}${quote}${rest}`);

    // Pipeline steps are flat, so a `channel:` key in the pipeline block belongs to a Filter step.
    // Mixer sources and Conv parameters also use `channel:`, but they live outside this block.
    if (inPipeline) {
      lines[i] = lines[i].replace(CHANNEL_LINE, (_m, prefix, space, channel, rest) =>
        `${prefix}channels:${space}[${channel}]${rest}`);
    }
  }

  let text = lines.join('\n');
  const config = yaml.load(text) as any;
  if (needsStructuralMigration(config)) {
    migrateStructure(config);
    text = yaml.dump(config, { lineWidth: -1 });
  }
  return { text, changed: text !== original };
}

function needsStructuralMigration(config: any): boolean {
  if (!config || typeof config !== 'object') return false;
  const hasOldChannel = (config.pipeline ?? []).some(
    (step: any) => step?.type === 'Filter' && step.channel !== undefined
  );
  return hasOldChannel || formatHolders(config).some((holder) => holder.format in FORMAT_RENAMES);
}

function migrateStructure(config: any): void {
  for (const step of config.pipeline ?? []) {
    if (step?.type === 'Filter' && step.channel !== undefined) {
      step.channels = [step.channel];
      delete step.channel;
    }
  }
  for (const holder of formatHolders(config)) {
    if (holder.format in FORMAT_RENAMES) holder.format = FORMAT_RENAMES[holder.format];
  }
}

/** Objects with a sample `format`: the devices and raw-file Conv filter parameters. */
function formatHolders(config: any): any[] {
  const holders = [config.devices?.capture, config.devices?.playback];
  for (const filter of Object.values(config.filters ?? {}) as any[]) {
    holders.push(filter?.parameters);
  }
  return holders.filter((holder) => holder && typeof holder.format === 'string');
}

// ---------------------------------------------------------------------------
// Migration of the configs on the device
// ---------------------------------------------------------------------------

export const MIGRATION_REPORT_PATH = path.join(CAMILLA_HOME, 'migration-report.json');

type InstanceName = 'configs' | 'preamp';

interface Instance {
  name: InstanceName;
  options: CamillaInstanceOptions;
  // Bundled config activated when the active config cannot be migrated
  fallback: string;
}

const INSTANCES: Instance[] = [
  { name: 'configs', options: MAIN_CAMILLA_OPTIONS, fallback: 'stereo-default.yaml' },
  { name: 'preamp', options: PREAMP_CAMILLA_OPTIONS, fallback: 'line-in-bypass-48k.yml' },
];

export interface MigrationFileResult {
  instance: InstanceName;
  file: string;
  // migrated: rewritten and valid · unchanged: already valid · failed: kept as it was, not valid
  status: 'migrated' | 'unchanged' | 'failed';
  // false when no CamillaDSP binary was available to validate the file
  checked: boolean;
  error?: string;
}

export interface MigrationReport {
  configFormat: 4;
  camillaDspBinary: string;
  migratedAt: string;
  // Copy of the configs before the migration, with a restore.sh; null if there was nothing to migrate
  backupDir: string | null;
  files: MigrationFileResult[];
  // Active configs that were invalid and replaced by a bundled default
  fallbacks: { instance: InstanceName; from: string; to: string }[];
  errors: string[];
}

export async function readMigrationReport(): Promise<MigrationReport | null> {
  try {
    return JSON.parse(await fs.readFile(MIGRATION_REPORT_PATH, 'utf-8'));
  } catch {
    return null;
  }
}

const isYaml = (name: string) => /\.ya?ml$/i.test(name);

async function listConfigFiles(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    // Symlinks (client_config.yml) point at files that are migrated themselves
    return entries.filter((e) => e.isFile() && isYaml(e.name)).map((e) => e.name).sort();
  } catch (error: any) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function backup(): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(CAMILLA_HOME, `backup-v2-${stamp}`);
  const restore = ['#!/bin/sh', '# Restores the CamillaDSP configs saved before the v4 migration.',
    '# Install a beatnik-hardware-api release with CamillaDSP v2 first, then run this as root.', 'set -e'];

  for (const { name, options } of INSTANCES) {
    try {
      await fs.cp(options.configDir, path.join(backupDir, name), { recursive: true, verbatimSymlinks: true });
      restore.push(`cp -a --remove-destination "${path.join(backupDir, name)}/." "${options.configDir}/"`);
    } catch (error: any) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  restore.push(`rm -f "${MIGRATION_REPORT_PATH}"`);
  restore.push('systemctl restart --no-block camilladsp.service');
  restore.push('if systemctl is-enabled --quiet snapserver.service; then systemctl restart --no-block camilladsp-preamp.service; fi');
  await fs.writeFile(path.join(backupDir, 'restore.sh'), restore.join('\n') + '\n', { mode: 0o755 });
  return backupDir;
}

async function migrateFile(instance: Instance, file: string, tmpDir: string): Promise<MigrationFileResult> {
  const filePath = path.join(instance.options.configDir, file);
  const original = await fs.readFile(filePath, 'utf-8');
  const result: MigrationFileResult = { instance: instance.name, file, status: 'unchanged', checked: false };

  let migrated: TextMigrationResult;
  try {
    migrated = migrateConfigText(original);
  } catch (error: any) {
    return { ...result, status: 'failed', error: `Could not parse YAML: ${error.message}` };
  }

  // Validate a copy, so the original stays in place if the new version is rejected
  const candidate = path.join(tmpDir, `${instance.name}-${file}`);
  await fs.writeFile(candidate, migrated.text, 'utf-8');
  const check = await checkCamillaConfig(candidate);
  result.checked = check.valid !== null;

  if (check.valid === false) {
    return { ...result, status: 'failed', error: check.error };
  }
  if (migrated.changed) {
    await fs.writeFile(filePath, migrated.text, 'utf-8');
    result.status = 'migrated';
  }
  return result;
}

/**
 * Migrates the configs in CAMILLA_HOME to the v4 format and validates each with the bundled
 * binary. Files that fail keep their original content. If an instance's active config fails,
 * the instance is switched to its bundled default config. Writes MIGRATION_REPORT_PATH, and
 * does nothing if that report already exists (unless force is set).
 */
export async function migrateDeviceConfigs(force = false): Promise<MigrationReport | null> {
  if (!force && (await readMigrationReport())) return null;

  // Missing bundled files first (as on API start): configs refer to the coefficient files,
  // and a fresh install gets its configs, so the report covers everything on the device.
  await seedCamillaConfigs();

  const report: MigrationReport = {
    configFormat: 4,
    camillaDspBinary: getCamillaBinary(),
    migratedAt: new Date().toISOString(),
    backupDir: null,
    files: [],
    fallbacks: [],
    errors: [],
  };

  const filesPerInstance = await Promise.all(INSTANCES.map((i) => listConfigFiles(i.options.configDir)));
  if (filesPerInstance.some((files) => files.length > 0)) {
    report.backupDir = await backup();
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'camilla-migration-'));
  try {
    for (const [index, instance] of INSTANCES.entries()) {
      for (const file of filesPerInstance[index]) {
        report.files.push(await migrateFile(instance, file, tmpDir));
      }
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  for (const instance of INSTANCES) {
    await applyFallback(instance, report);
  }

  await fs.mkdir(CAMILLA_HOME, { recursive: true });
  await fs.writeFile(MIGRATION_REPORT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf-8');
  return report;
}

async function applyFallback(instance: Instance, report: MigrationReport): Promise<void> {
  const service = new CamillaService(instance.options);
  let active: string;
  try {
    active = await service.getDefaultConfig();
  } catch {
    return; // no active config (instance not set up)
  }

  const resultOf = (file: string) => report.files.find((f) => f.instance === instance.name && f.file === file);
  if (resultOf(active)?.status !== 'failed') return;

  const fallback = resultOf(instance.fallback);
  if (!fallback || fallback.status === 'failed') {
    report.errors.push(
      `${instance.name}: active config ${active} is not valid for CamillaDSP v4, and the fallback ${instance.fallback} is missing or not valid either`
    );
    return;
  }

  try {
    // The main instance gets the playback device of the configured HAT, like PUT /camilla/configs/default
    const hatId = instance.name === 'configs' ? (await new ConfigService().getActiveConfig())?.id : undefined;
    await service.setDefaultConfig(instance.fallback, hatId);
    report.fallbacks.push({ instance: instance.name, from: active, to: instance.fallback });
  } catch (error: any) {
    report.errors.push(`${instance.name}: could not switch to ${instance.fallback}: ${error.message}`);
  }
}
