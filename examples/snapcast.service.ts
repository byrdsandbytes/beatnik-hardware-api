import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';

export interface SnapcastStatus {
  active: boolean;  // Is the service currently running (systemctl is-active)
  enabled: boolean; // Is the service set to start on boot (systemctl is-enabled)
}

export interface SnapcastActionResponse extends SnapcastStatus {
  success: boolean;
  message: string;
}

// Shairport Sync configuration of Snapserver's AirPlay sources (/etc/shairport-snapcast.conf).
// Only the `general` group is exposed; Snapserver gives its Shairport Sync instances the
// `stdout` backend, so the backend groups (alsa, ...) of the file have no effect.

// Values as they stand in the file: strings are unquoted, numbers parsed
export type ShairportValue = string | number;
export type ShairportSettings = Record<string, ShairportValue>;

// Settings PUT accepts (keys of `editable` in GET). Any other key is rejected with 400,
// but any key can be removed by sending null.
export type ShairportSettingName =
  | 'ignore_volume_control'                          // 'yes' | 'no'
  | 'volume_control_profile'                         // 'standard' | 'flat' | 'dasl_tapered'
  | 'volume_range_db'                                // integer, 30..150
  | 'volume_max_db'                                  // -96.2..0
  | 'default_airplay_volume'                         // -30..0
  | 'interpolation'                                  // 'auto' | 'basic' | 'soxr' | 'vernier'
  | 'playback_mode'                                  // 'stereo' | 'mono' | 'reverse stereo' | 'both left' | 'both right'
  | 'drift_tolerance_in_seconds'                     // >= 0
  | 'resync_threshold_in_seconds'                    // >= 0, 0 disables resync
  | 'audio_backend_latency_offset_in_seconds'        // -10..10
  | 'audio_backend_buffer_desired_length_in_seconds'; // >= 0

// Constraints of one editable setting, for building a form
export type ShairportSettingSpec =
  | { type: 'enum'; values: string[]; description: string }
  | { type: 'int'; min?: number; max?: number; description: string }
  | { type: 'float'; min?: number; max?: number; description: string };

export interface ShairportConfig {
  path: string;                                    // e.g. '/etc/shairport-snapcast.conf'
  exists: boolean;                                 // false until the first PUT creates the file
  settings: ShairportSettings;                     // Whole `general` group as it is in the file
  editable: Record<ShairportSettingName, ShairportSettingSpec>;
}

// Partial update: set a value, or null to remove the setting (Shairport Sync then uses its default)
export type ShairportSettingsUpdate = Partial<Record<ShairportSettingName, ShairportValue>> &
  Record<string, ShairportValue | null | undefined>;

export interface ShairportConfigResponse {
  status: 'success';
  settings: ShairportSettings;    // The `general` group after the change
  snapserverRestarted: boolean;   // false if Snapserver was not running or restart=false was given
}

@Injectable({
  providedIn: 'root'
})
export class SnapcastService {
  // TODO: Update this URL to point to your Raspberry Pi's IP address and port
  // e.g., 'http://192.168.1.100:4410/api/snapcast'
  // Or use a proxy.conf.json in Angular to forward /api requests
  private apiUrl = 'http://localhost:4410/api/snapcast';

  constructor(private http: HttpClient) {}

  /**
   * Check if Snapserver is running and enabled
   */
  getStatus(): Observable<SnapcastStatus> {
    return this.http.get<SnapcastStatus>(`${this.apiUrl}/status`);
  }

  /**
   * Enable Snapserver (starts immediately and enables on boot)
   */
  enable(): Observable<SnapcastActionResponse> {
    return this.http.post<SnapcastActionResponse>(`${this.apiUrl}/enable`, {});
  }

  /**
   * Disable Snapserver (stops immediately and disables on boot)
   */
  disable(): Observable<SnapcastActionResponse> {
    return this.http.post<SnapcastActionResponse>(`${this.apiUrl}/disable`, {});
  }

  /**
   * Restart Snapserver
   */
  restartServer(): Observable<{ success: boolean; message: string }> {
    return this.http.post<{ success: boolean; message: string }>(`${this.apiUrl}/restart-server`, {});
  }

  /**
   * Restart Snapclient
   */
  restartClient(): Observable<{ success: boolean; message: string }> {
    return this.http.post<{ success: boolean; message: string }>(`${this.apiUrl}/restart-client`, {});
  }

  /**
   * Get the Shairport Sync settings of the AirPlay sources, plus the constraints of the
   * settings that can be changed (`editable`)
   */
  getShairportConfig(): Observable<ShairportConfig> {
    return this.http.get<ShairportConfig>(`${this.apiUrl}/shairport/config`);
  }

  /**
   * Change Shairport Sync settings. Only the given keys change; null removes a setting.
   * Snapserver (which runs the Shairport Sync instances) is restarted if it is running,
   * so playback is briefly interrupted. Pass restart = false to only write the file.
   *
   * Example: let AirPlay senders control the volume themselves
   *   updateShairportConfig({ ignore_volume_control: 'no', volume_range_db: 60 })
   */
  updateShairportConfig(changes: ShairportSettingsUpdate, restart = true): Observable<ShairportConfigResponse> {
    const params = restart ? {} : { restart: 'false' };
    return this.http.put<ShairportConfigResponse>(`${this.apiUrl}/shairport/config`, changes, { params });
  }
}
