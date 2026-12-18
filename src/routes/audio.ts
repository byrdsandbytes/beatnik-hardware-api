import { FastifyInstance } from 'fastify';
import { ConfigService } from '../services/config.service';
import { CamillaService, PREAMP_CAMILLA_OPTIONS } from '../services/camilla.service';
import { DetectionService } from '../services/detection.service';
import { readMigrationReport } from '../services/camilla-migration';
import { SUPPORTED_HATS, hasHeadphoneJack, hasDualHdmi } from '../types/hats';
import { getPiModel } from '../services/system.service';
import { exec } from 'child_process';

const configService = new ConfigService();
const camillaService = new CamillaService();
const preampCamillaService = new CamillaService(PREAMP_CAMILLA_OPTIONS);
const detectionService = new DetectionService();

export async function audioRoutes(fastify: FastifyInstance) {
  
  // GET /api/hardware/hats
  // Liste aller möglichen Optionen
  fastify.get('/hats', async () => {
    return Object.values(SUPPORTED_HATS);
  });

  // GET /api/hardware/camilla/configs
  // Liste verfügbarer CamillaDSP Config-Dateien
  fastify.get('/camilla/configs', async (request, reply) => {
    try {
      const configs = await camillaService.listAvailableConfigs();
      return { configs };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to list CamillaDSP configs' });
    }
  });

  // GET /api/hardware/camilla/configs/default
  // Aktive Standard-Config ermitteln
  fastify.get('/camilla/configs/default', async (request, reply) => {
    try {
      const fileName = await camillaService.getDefaultConfig();
      return { fileName };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to get default CamillaDSP config' });
    }
  });

  // PUT /api/hardware/camilla/configs/default
  // Body: { fileName: 'my_profile.yml' }
  // Setzt die Standard-Config via Symlink auf client_config.yml
  fastify.put<{ Body: { fileName: string } }>('/camilla/configs/default', async (request, reply) => {
    const { fileName } = request.body || {};

    if (!fileName || typeof fileName !== 'string') {
      return reply.code(400).send({ error: 'fileName is required' });
    }

    try {
      const activeConfig = await configService.getActiveConfig();
      await camillaService.setDefaultConfig(fileName, activeConfig?.id);
      await camillaService.restartService();
      return { status: 'success', fileName, camillaRestarted: true };
    } catch (error) {
      request.log.error(error);
      const message = error instanceof Error ? error.message : 'Failed to set default CamillaDSP config';
      return reply.code(400).send({ error: message });
    }
  });

  // Preamp CamillaDSP instance (camilladsp/preamp), same logic as the main instance.
  // No HAT patching here: the preamp plays back into a Snapcast pipe, not a HAT.

  // GET /api/hardware/camilla/preamp/configs
  fastify.get('/camilla/preamp/configs', async (request, reply) => {
    try {
      const configs = await preampCamillaService.listAvailableConfigs();
      return { configs };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to list preamp CamillaDSP configs' });
    }
  });

  // GET /api/hardware/camilla/preamp/configs/default
  fastify.get('/camilla/preamp/configs/default', async (request, reply) => {
    try {
      const fileName = await preampCamillaService.getDefaultConfig();
      return { fileName };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({ error: 'Failed to get default preamp CamillaDSP config' });
    }
  });

  // PUT /api/hardware/camilla/preamp/configs/default
  // Body: { fileName: 'vinyl-riaa-static-48k.yml' }
  fastify.put<{ Body: { fileName: string } }>('/camilla/preamp/configs/default', async (request, reply) => {
    const { fileName } = request.body || {};

    if (!fileName || typeof fileName !== 'string') {
      return reply.code(400).send({ error: 'fileName is required' });
    }

    try {
      await preampCamillaService.setDefaultConfig(fileName);
      await preampCamillaService.restartService();
      return { status: 'success', fileName, camillaRestarted: true };
    } catch (error) {
      request.log.error(error);
      const message = error instanceof Error ? error.message : 'Failed to set default preamp CamillaDSP config';
      return reply.code(400).send({ error: message });
    }
  });

  // GET /api/hardware/status
  // Gibt zurück: Was ist eingestellt? Was wurde erkannt?
  fastify.get('/status', async () => {
    const [active, detected, eepromDisabled, camillaConfigFile, preampConfigFile, camillaMigration] = await Promise.all([
      configService.getActiveConfig(),
      detectionService.detectConnectedHat(),
      configService.isEepromReadDisabled(),
      camillaService.getDefaultConfig(),
      // Preamp is optional, a missing setup must not break the status route
      preampCamillaService.getDefaultConfig().catch(() => null),
      readMigrationReport()
    ]);

    return {
      currentConfig: active,
      detectedHardware: detected,
      isMatch: active?.id === detected?.id,
      eepromReadDisabled: eepromDisabled,
      camillaConfigFile,
      preampConfigFile,
      // Result of the CamillaDSP v2 -> v4 config migration, null if it has not run
      camillaMigration
    };
  });

  // POST /api/hardware/apply
  // Body: { hatId: 'hifiberry-amp' }
  // Führt das volle Update durch (System + Audio Engine)
  fastify.post<{ Body: { hatId: string } }>('/apply', async (request, reply) => {
    const { hatId } = request.body;
    
    if (!hatId || !SUPPORTED_HATS[hatId]) {
      return reply.code(400).send({ error: 'Invalid HAT ID' });
    }

    if (hatId === 'none') {
      const model = await getPiModel();
      if (!hasHeadphoneJack(model)) {
        return reply.code(400).send({ error: `${model} has no headphone jack. Use a HAT, USB DAC or HDMI instead.` });
      }
    }

    if (hatId === 'rpi-hdmi1') {
      const model = await getPiModel();
      if (!hasDualHdmi(model)) {
        return reply.code(400).send({ error: `${model} has only one HDMI port. Use HDMI 0 instead.` });
      }
    }

    try {
      request.log.info(`Applying configuration for ${hatId}...`);
      
      // 1. config.txt (Boot Overlay)
      await configService.setHat(hatId);
      
      // 2. camilladsp.yml (Audio Routing)
      await camillaService.updateConfig(hatId);
      await camillaService.restartService();

      return { 
        status: 'success', 
        message: 'Configuration applied. CamillaDSP restarted. Reboot required.', 
        camillaRestarted: true,
        rebootRequired: true 
      };
    } catch (error) {
      request.log.error(error);
      return reply.code(500).send({
        error: 'Failed to apply configuration',
        details: error instanceof Error ? error.message : undefined
      });
    }
  });

  // POST /api/hardware/reboot
  fastify.post('/reboot', async (request, reply) => {
    reply.send({ status: 'rebooting' });
    setTimeout(() => { exec('reboot'); }, 1000);
  });
}