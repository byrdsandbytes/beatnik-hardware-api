import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';

// Interfaces matching the API types

export interface NetworkQuality {
  interface: string;               // e.g. 'wlan0'
  ssid: string | null;
  band: '2.4GHz' | '5GHz' | '6GHz' | null;
  frequency: number | null;        // MHz
  linkQuality: number | null;      // Percentage, 0-100
  signalLevel: number | null;      // dBm
  noiseLevel: number | null;       // dBm
}

// Updatable through /api/update (see update.service.ts)
export type UpdateTarget = 'bleno' | 'controller' | 'shairport-sync' | 'api';
// Version is reported only, these are updated together with api (camilladsp) or shairport-sync (nqptp)
export type ComponentTarget = 'camilladsp' | 'nqptp' | 'librespot' | 'snapserver' | 'snapclient';

export interface VersionInfo {
  target: UpdateTarget | ComponentTarget;
  installed: boolean;
  version: string | null;          // null if not installed or unknown
  updatable: boolean;              // True for bleno, controller, shairport-sync and api
  image?: string;                  // Controller only: Docker image reference
  imageId?: string;                // Controller only: image ID of the running container
}

export interface SystemInfo {
  hostname: string;
  ipAddresses: string[];
  totalRam: number;                // MB
  freeRam: number;                 // MB
  temperature: number | null;      // CPU temperature in °C
  os: string;                      // e.g. 'Debian GNU/Linux 12 (bookworm)'
  macAddress: string | null;
  storageType: string | null;      // e.g. 'SD (SC64G)' or 'NVMe (...)'
  model: string;                   // e.g. 'Raspberry Pi 5 Model B Rev 1.0'
  networkQuality: NetworkQuality | null; // null when not connected via WiFi
  versions: VersionInfo[];         // Same as GET /api/update/versions
}

@Injectable({
  providedIn: 'root'
})
export class SystemService {
  // TODO: Update this URL to point to your Raspberry Pi's IP address and port
  // e.g., 'http://192.168.1.100:3000/api/system'
  // Or use a proxy.conf.json in Angular to forward /api requests
  private apiUrl = 'http://localhost:3000/api/system';

  constructor(private http: HttpClient) {}

  /**
   * Get system information: network, RAM, temperature, OS, model
   * and the installed versions of all Beatnik and audio components
   */
  getInfo(): Observable<SystemInfo> {
    return this.http.get<SystemInfo>(`${this.apiUrl}/info`);
  }

  /**
   * Get the installed version of a single component from the info response,
   * e.g. getVersion(info, 'snapserver') -> '0.29.0'
   */
  getVersion(info: SystemInfo, target: VersionInfo['target']): string | null {
    return info.versions.find((v) => v.target === target)?.version ?? null;
  }

  /**
   * Reboot the Pi. The API replies before rebooting, so expect it to be
   * unreachable for a while afterwards.
   */
  reboot(): Observable<{ message: string }> {
    return this.http.post<{ message: string }>(`${this.apiUrl}/reboot`, {});
  }
}
