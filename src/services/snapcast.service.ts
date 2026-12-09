import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

export class SnapcastService {
  /**
   * Checks if the snapserver service is active (running) and enabled (starts on boot)
   */
  async getStatus(): Promise<{ enabled: boolean; active: boolean }> {
    let active = false;
    let enabled = false;

    try {
      // Check if active (running)
      try {
        await execAsync('systemctl is-active snapserver');
        active = true;
      } catch (e) {
        // Exit code non-zero means inactive
        active = false;
      }

      // Check if enabled (starts on boot)
      try {
        await execAsync('systemctl is-enabled snapserver');
        enabled = true;
      } catch (e) {
        // Exit code non-zero means disabled
        enabled = false;
      }

      return { active, enabled };
    } catch (error) {
      console.error('Error checking snapserver status:', error);
      throw new Error('Failed to check snapserver status');
    }
  }

  /**
   * Enables the snapserver service to start on boot and starts it strictly now.
   * Also enables the CamillaDSP preamp, which feeds line-in into Snapserver.
   */
  async enable(): Promise<void> {
    try {
      await execAsync('sudo systemctl enable --now snapserver');

      // --no-block: the preamp waits for Snapserver's line-in pipe before it starts
      try {
        await execAsync('sudo systemctl enable camilladsp-preamp');
        await execAsync('sudo systemctl start --no-block camilladsp-preamp');
      } catch (e) {
        console.warn('Failed to enable camilladsp-preamp:', e);
      }

      // Also start the beatnik-controller container if it exists
      try {
        await execAsync('sudo docker start beatnik-controller');
      } catch (e) {
        console.warn('Failed to start beatnik-controller container:', e);
      }
    } catch (error) {
      console.error('Error enabling snapserver:', error);
      throw new Error('Failed to enable snapserver');
    }
  }

  /**
   * Disables the snapserver service from starting on boot and stops it immediately
   * Also disables the CamillaDSP preamp (it only feeds Snapserver) and restarts the
   * snapclient so it can immediately search for another server
   */
  async disable(): Promise<void> {
    try {
      // Stop the beatnik-controller container first
      try {
        await execAsync('sudo docker stop beatnik-controller');
      } catch (e) {
        console.warn('Failed to stop beatnik-controller container:', e);
      }

      try {
        await execAsync('sudo systemctl disable --now camilladsp-preamp');
      } catch (e) {
        console.warn('Failed to disable camilladsp-preamp:', e);
      }

      await execAsync('sudo systemctl disable --now snapserver');
      await execAsync('sudo systemctl restart snapclient');
    } catch (error) {
      console.error('Error disabling snapserver or restarting snapclient:', error);
      throw new Error('Failed to disable snapserver');
    }
  }

  /**
   * Restarts the snapserver service
   */
  async restartServer(): Promise<void> {
    try {
      await execAsync('sudo systemctl restart snapserver');
    } catch (error) {
      console.error('Error restarting snapserver:', error);
      throw new Error('Failed to restart snapserver');
    }
  }

  /**
   * Restarts the snapclient service
   */
  async restartClient(): Promise<void> {
    try {
      await execAsync('sudo systemctl restart snapclient');
    } catch (error) {
      console.error('Error restarting snapclient:', error);
      throw new Error('Failed to restart snapclient');
    }
  }
}

export const snapcastService = new SnapcastService();
