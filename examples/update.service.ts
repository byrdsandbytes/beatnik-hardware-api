import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, of, timer } from 'rxjs';
import { catchError, switchMap, takeWhile } from 'rxjs/operators';

export type UpdateTarget = 'bleno' | 'controller' | 'api' | 'raspotify';
export type UpdateState = 'idle' | 'running' | 'success' | 'failed';

export interface UpdateStatus {
  target: UpdateTarget;
  state: UpdateState;
  prerelease?: boolean; // bleno and api only: whether pre-releases were considered
  startedAt?: string;
  finishedAt?: string;
  message?: string;
  output?: string; // Tail of the update log
}

export interface UpdateOverview {
  busy: boolean; // True while an update is running
  targets: UpdateStatus[];
}

// Emitted by pollUntilDone() while the API is unreachable (it restarts after an 'api' update)
export interface UpdateOffline {
  offline: true;
}

// Reported by /versions only, these cannot be updated through the API
export type ComponentTarget = 'camilladsp' | 'shairport-sync' | 'librespot' | 'snapserver' | 'snapclient';

export interface VersionInfo {
  target: UpdateTarget | ComponentTarget;
  installed: boolean;
  version: string | null;
  updatable: boolean; // True for bleno, controller, api and raspotify
  image?: string; // Controller only
  imageId?: string; // Controller only
}

export interface StartUpdateResponse {
  success: boolean;
  message: string;
  targets: UpdateTarget[];
  prerelease: boolean; // Echo of the request option
}

export interface UpdateOptions {
  /**
   * Also consider GitHub pre-releases for 'bleno' and 'api'. Every build is published as a
   * pre-release first and promoted manually; by default only promoted releases are installed.
   * Ignored by 'controller' and 'raspotify'.
   */
  prerelease?: boolean;
}

@Injectable({
  providedIn: 'root'
})
export class UpdateService {
  // TODO: Update this URL to point to your Raspberry Pi's IP address and port
  // e.g., 'http://192.168.1.100:4410/api/update'
  // Or use a proxy.conf.json in Angular to forward /api requests
  private apiUrl = 'http://localhost:4410/api/update';

  constructor(private http: HttpClient) {}

  /**
   * Get the state of the last update for every target
   */
  getStatus(): Observable<UpdateOverview> {
    return this.http.get<UpdateOverview>(`${this.apiUrl}/status`);
  }

  /**
   * Get the installed versions of api, bleno, controller and the audio components
   * (camilladsp, shairport-sync, librespot, snapserver, snapclient)
   */
  getVersions(): Observable<{ versions: VersionInfo[] }> {
    return this.http.get<{ versions: VersionInfo[] }>(`${this.apiUrl}/versions`);
  }

  /**
   * Start an update (returns immediately, the update runs in the background).
   * - 'bleno' and 'api' install the latest .deb release with apt (404 if the package is not installed).
   *   If the installed version is already the latest, the status message says so.
   * - 'controller' pulls the latest Docker image.
   * - 'raspotify' upgrades the raspotify package from its apt repository (404 if the package is not installed).
   * - 'all' runs bleno, controller, raspotify and api in that order; it stops at the first failure.
   * Responds with 409 if another update is already running.
   * With { prerelease: true } the Debian package targets also install pre-releases (beta channel).
   * If the installed version is newer than the chosen release, nothing is installed (no downgrade).
   */
  update(target: UpdateTarget | 'all', options: UpdateOptions = {}): Observable<StartUpdateResponse> {
    const params = options.prerelease ? { prerelease: 'true' } : {};
    return this.http.post<StartUpdateResponse>(`${this.apiUrl}/${target}`, {}, { params });
  }

  /**
   * Poll the status until no update is running anymore.
   * Updating 'api' restarts the Hardware API, so requests fail for a few seconds.
   * Failed polls are emitted as { offline: true } and polling continues until the API
   * is reachable again and reports busy = false.
   */
  pollUntilDone(intervalMs = 3000): Observable<UpdateOverview | UpdateOffline> {
    return timer(0, intervalMs).pipe(
      switchMap(() =>
        this.getStatus().pipe(catchError(() => of<UpdateOffline>({ offline: true })))
      ),
      takeWhile(status => 'offline' in status || status.busy, true)
    );
  }
}
