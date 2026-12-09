import { execFile } from 'child_process';
import { existsSync } from 'fs';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

// The Debian package ships the pinned CamillaDSP binary in <install dir>/bin (see CAMILLADSP_VERSION).
const BUNDLED_BINARY = path.resolve(__dirname, '../../bin/camilladsp');

/**
 * Path of the CamillaDSP binary: CAMILLADSP_BIN, else the bundled binary,
 * else `camilladsp` from PATH (source installs without the bundled binary).
 */
export function getCamillaBinary(): string {
  if (process.env.CAMILLADSP_BIN) return process.env.CAMILLADSP_BIN;
  return existsSync(BUNDLED_BINARY) ? BUNDLED_BINARY : 'camilladsp';
}

export type ConfigCheckResult =
  | { valid: true }
  | { valid: false; error: string }
  // The binary is missing (e.g. development machine): the config could not be checked
  | { valid: null; error: string };

/** Validates a config file with `camilladsp --check`, without touching the running service. */
export async function checkCamillaConfig(configPath: string): Promise<ConfigCheckResult> {
  try {
    await execFileAsync(getCamillaBinary(), ['--check', configPath], { timeout: 15_000 });
    return { valid: true };
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      return { valid: null, error: `CamillaDSP binary not found (${getCamillaBinary()})` };
    }
    return { valid: false, error: checkErrorMessage(`${error?.stdout ?? ''}\n${error?.stderr ?? ''}`) };
  }
}

/** Keeps the lines after "Invalid config file!" (the actual reason), without log prefixes. */
function checkErrorMessage(output: string): string {
  const lines = output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^\d{4}-\d{2}-\d{2} /.test(line) && line !== 'Config is not valid');
  const marker = lines.indexOf('Invalid config file!');
  const relevant = marker >= 0 ? lines.slice(marker + 1) : lines;
  return relevant.join('\n') || 'Config is not valid';
}
