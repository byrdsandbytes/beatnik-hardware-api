/**
 * Ports the API listens on.
 *
 * The API moved from port 3000 to 4410 (BA-41). Port 3000 stays open as a deprecated
 * alias until LEGACY_PORT_SUNSET so that existing controllers keep working; the first
 * release after that date removes the legacy listener. There is no automatic shutdown
 * on the date itself: an un-updated controller must not break on a random reboot.
 *
 * Env overrides: PORT (default 4410), LEGACY_PORT (default 3000, 0 disables).
 */
function envPort(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`${name} must be a port number (0-65535), got "${raw}"`);
  }
  return port;
}

export const PORT = envPort('PORT', 4410);
export const LEGACY_PORT = envPort('LEGACY_PORT', 3000);
export const LEGACY_PORT_SUNSET = new Date('2027-12-31T23:59:59Z');
export const LEGACY_PORT_DOCS = 'https://github.com/byrdsandbytes/beatnik-hardware-api#ports';
