import { FastifyInstance } from 'fastify';
import { UPDATE_TARGETS, UpdateError, UpdateRequest, updateService } from '../services/update.service';

// Query flag parsing: ?prerelease=true or ?prerelease=1
function isTrue(value: unknown): boolean {
  return value === 'true' || value === '1' || value === true;
}

export async function updateRoutes(fastify: FastifyInstance) {
  // State of the last update per target
  fastify.get('/status', async () => {
    return { busy: updateService.isBusy(), targets: updateService.getStatus() };
  });

  // Installed versions of api, bleno, controller, raspotify and the audio components
  fastify.get('/versions', async (request, reply) => {
    try {
      return { versions: await updateService.getVersions() };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to read versions' });
    }
  });

  // Start an update in the background: bleno | controller | raspotify | api | all
  // ?prerelease=true also considers GitHub pre-releases for the Debian package targets (bleno, api)
  fastify.post<{ Params: { target: string }; Querystring: { prerelease?: string } }>('/:target', async (request, reply) => {
    const { target } = request.params;
    const prerelease = isTrue(request.query.prerelease);
    if (target !== 'all' && !UPDATE_TARGETS.includes(target as any)) {
      return reply.code(400).send({
        error: `Unknown target "${target}". Use one of: ${[...UPDATE_TARGETS, 'all'].join(', ')}`,
      });
    }

    try {
      const targets = await updateService.start(target as UpdateRequest, { prerelease });
      return reply.code(202).send({
        success: true,
        message: `Update started for: ${targets.join(', ')}${prerelease ? ' (pre-releases included)' : ''}`,
        targets,
        prerelease,
      });
    } catch (error) {
      if (error instanceof UpdateError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to start update' });
    }
  });
}
