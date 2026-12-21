import { FastifyInstance } from 'fastify';
import { snapcastService } from '../services/snapcast.service';
import {
  shairportService,
  ShairportConfigError,
  SHAIRPORT_CONFIG_PATH,
  SHAIRPORT_SETTINGS
} from '../services/shairport.service';

export async function snapcastRoutes(fastify: FastifyInstance) {
  fastify.get('/status', async (request, reply) => {
    try {
      const status = await snapcastService.getStatus();
      return status;
    } catch (error) {
      reply.code(500).send({ error: 'Failed to fetch status' });
    }
  });

  fastify.post('/enable', async (request, reply) => {
    try {
      await snapcastService.enable();
      const status = await snapcastService.getStatus();
      return { success: true, message: 'Snapserver enabled', ...status };
    } catch (error) {
      reply.code(500).send({ error: 'Failed to enable snapserver' });
    }
  });

  fastify.post('/disable', async (request, reply) => {
    try {
      await snapcastService.disable();
      const status = await snapcastService.getStatus();
      return { success: true, message: 'Snapserver disabled', ...status };
    } catch (error) {
      reply.code(500).send({ error: 'Failed to disable snapserver' });
    }
  });

  fastify.post('/restart-server', async (request, reply) => {
    try {
      await snapcastService.restartServer();
      return { success: true, message: 'Snapserver restarted' };
    } catch (error) {
      reply.code(500).send({ error: 'Failed to restart snapserver' });
    }
  });

  fastify.post('/restart-client', async (request, reply) => {
    try {
      await snapcastService.restartClient();
      return { success: true, message: 'Snapclient restarted' };
    } catch (error) {
      reply.code(500).send({ error: 'Failed to restart snapclient' });
    }
  });

  // GET /api/snapcast/shairport/config
  // Shairport Sync settings used by Snapserver's AirPlay sources (`general` group of
  // /etc/shairport-snapcast.conf) and the settings the API accepts in PUT.
  fastify.get('/shairport/config', async (request, reply) => {
    try {
      const { exists, settings } = await shairportService.getSettings();
      return { path: SHAIRPORT_CONFIG_PATH, exists, settings, editable: SHAIRPORT_SETTINGS };
    } catch (error) {
      request.log.error(error);
      const status = error instanceof ShairportConfigError ? error.statusCode : 500;
      return reply.code(status).send({
        error: 'Failed to read Shairport Sync config',
        details: error instanceof Error ? error.message : undefined
      });
    }
  });

  // PUT /api/snapcast/shairport/config
  // Body: { "ignore_volume_control": "no", "volume_range_db": 60, "resend_control": null }
  // Merges the given settings into the `general` group; `null` removes a setting. Other
  // settings in the file stay as they are. Snapserver (which runs the Shairport Sync
  // instances) is restarted if it is running, unless `?restart=false` is given.
  fastify.put<{ Body: Record<string, unknown>; Querystring: { restart?: string } }>(
    '/shairport/config',
    async (request, reply) => {
      const body = request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return reply.code(400).send({ error: 'Body must be an object of settings' });
      }
      const restart = request.query.restart !== 'false';

      let settings;
      try {
        settings = await shairportService.updateSettings(body);
      } catch (error) {
        if (error instanceof ShairportConfigError) {
          request.log.warn(error.message);
          return reply.code(error.statusCode).send({ error: error.message });
        }
        request.log.error(error);
        return reply.code(500).send({
          error: 'Failed to write Shairport Sync config',
          details: error instanceof Error ? error.message : undefined
        });
      }

      let snapserverRestarted = false;
      if (restart) {
        try {
          snapserverRestarted = await shairportService.applyToSnapserver();
        } catch (error) {
          request.log.error(error);
          return reply.code(500).send({
            error: 'Shairport Sync config saved, but restarting Snapserver failed',
            details: error instanceof Error ? error.message : undefined,
            settings
          });
        }
      }
      return { status: 'success', settings, snapserverRestarted };
    }
  );
}
