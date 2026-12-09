/**
 * Migrates CamillaDSP configs from the v2 to the v4 format.
 *
 *   node dist/migrate-camilla.js device [--force]
 *     Migrates the configs in CAMILLA_HOME (run as root by the package's postinst).
 *     Does nothing if <CAMILLA_HOME>/migration-report.json exists, unless --force is given.
 *
 *   node dist/migrate-camilla.js files <file>...
 *     Rewrites the given files in place without validating them (used for the bundled configs;
 *     validate those with scripts/check-camilla-configs.sh).
 */
import { promises as fs } from 'fs';
import { migrateConfigText, migrateDeviceConfigs } from './services/camilla-migration';

async function migrateFiles(files: string[]): Promise<void> {
  for (const file of files) {
    const original = await fs.readFile(file, 'utf-8');
    const { text, changed } = migrateConfigText(original);
    if (changed) await fs.writeFile(file, text, 'utf-8');
    console.log(`${changed ? 'migrated ' : 'unchanged'} ${file}`);
  }
}

async function migrateDevice(force: boolean): Promise<void> {
  const report = await migrateDeviceConfigs(force);
  if (!report) {
    console.log('CamillaDSP configs are already migrated (use --force to run again)');
    return;
  }
  for (const file of report.files) {
    const note = file.checked ? '' : ' (not validated: CamillaDSP binary missing)';
    console.log(`${file.status.padEnd(9)} ${file.instance}/${file.file}${note}${file.error ? `\n          ${file.error.replace(/\n/g, '\n          ')}` : ''}`);
  }
  for (const fallback of report.fallbacks) {
    console.log(`fallback  ${fallback.instance}: ${fallback.from} is not valid, switched to ${fallback.to}`);
  }
  for (const error of report.errors) console.error(`error     ${error}`);
  if (report.backupDir) console.log(`Backup of the previous configs: ${report.backupDir} (restore.sh restores them)`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'device') return migrateDevice(args.includes('--force'));
  if (command === 'files' && args.length > 0) return migrateFiles(args);
  console.error('Usage: migrate-camilla device [--force] | migrate-camilla files <file>...');
  process.exit(2);
}

main().catch((error) => {
  console.error('CamillaDSP config migration failed:', error);
  process.exit(1);
});
