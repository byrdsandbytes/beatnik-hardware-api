import Fastify from 'fastify';
import cors from '@fastify/cors';
import http from 'http';
import { audioRoutes } from './routes/audio';
import { snapcastRoutes } from './routes/snapcast';
import { systemRoutes } from './routes/system';
import { updateRoutes } from './routes/update';
import { seedCamillaConfigs } from './services/camilla.service';
import { mdnsService } from './services/mdns.service';
import { PORT, LEGACY_PORT, LEGACY_PORT_SUNSET, LEGACY_PORT_DOCS } from './config/ports';

const server = Fastify({
  logger: true
});

// CORS aktivieren
server.register(cors, { 
  origin: true // Erlaubt alle Origins (für Entwicklung ok, später einschränken)
});

// Routen registrieren
server.register(audioRoutes, { prefix: '/api/hardware' });
server.register(systemRoutes, { prefix: '/api/system' });
server.register(snapcastRoutes, { prefix: '/api/snapcast' });
server.register(updateRoutes, { prefix: '/api/update' });

// Requests that arrive on the deprecated port get RFC 9745 / RFC 8594 headers so clients can
// notice the migration. Logged once per client address so the device log shows who still uses it.
const legacyClients = new Set<string>();
server.addHook('onSend', async (request, reply) => {
  if (!LEGACY_PORT || request.raw.socket.localPort !== LEGACY_PORT) return;
  reply.header('Deprecation', 'true');
  reply.header('Sunset', LEGACY_PORT_SUNSET.toUTCString());
  reply.header('Link', `<${LEGACY_PORT_DOCS}>; rel="deprecation"`);
  const client = request.ip;
  if (!legacyClients.has(client)) {
    legacyClients.add(client);
    server.log.warn(
      `Client ${client} uses deprecated port ${LEGACY_PORT}; switch to port ${PORT} ` +
      `(port ${LEGACY_PORT} is removed after ${LEGACY_PORT_SUNSET.toISOString().slice(0, 10)})`
    );
  }
});

/**
 * Listen on the deprecated port with a plain HTTP server that hands every request to the
 * same Fastify instance (same routes, same state). A port already in use must not stop the
 * service: the API is still reachable on PORT.
 */
function listenLegacy(): Promise<void> {
  return new Promise((resolve) => {
    const legacy = http.createServer((req, res) => server.server.emit('request', req, res));
    legacy.once('error', (err: NodeJS.ErrnoException) => {
      server.log.warn(`Legacy port ${LEGACY_PORT} not available (${err.code || err.message}); serving only port ${PORT}`);
      resolve();
    });
    legacy.listen(LEGACY_PORT, '0.0.0.0', () => {
      console.log(`⚠️  Also listening on deprecated port ${LEGACY_PORT} until ${LEGACY_PORT_SUNSET.toISOString().slice(0, 10)}`);
      resolve();
    });
  });
}

const start = async () => {
  try {
    try {
      await seedCamillaConfigs();
    } catch (err) {
      server.log.error(err, 'Failed to seed CamillaDSP configs');
    }

    // Host 0.0.0.0 erlaubt Zugriff vom Controller Container oder LAN
    await server.listen({ port: PORT, host: '0.0.0.0' });
    console.log(`🎧 Beatnik Hardware Service is running on port ${PORT}`);

    if (LEGACY_PORT) {
      await listenLegacy();
    }
    
    // Start mDNS advertisement
    await mdnsService.start();
  } catch (err) {
    server.log.error(err);
    process.exit(1);
  }
};

// Graceful shutdown
const shutdown = async () => {
  console.log('Shutting down...');
  await mdnsService.stop();
  process.exit(0);
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

start();
