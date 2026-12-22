import { invoke } from '@tauri-apps/api/core';
import type { StreamOptions, StreamProbe, StreamUrl } from '../lib/streamPlan';
export * from '../lib/streamPlan';

export async function probeStream(path: string): Promise<StreamProbe> {
  return invoke<StreamProbe>('stream_probe', { path });
}

export async function detectStreamEncoder(): Promise<string> {
  return invoke<string>('stream_encoder');
}

export function encoderLabel(name: string | null | undefined): string {
  switch (name) {
    case 'h264_videotoolbox':
      return 'Apple VideoToolbox (hardware)';
    case 'h264_nvenc':
      return 'NVIDIA NVENC (hardware)';
    case 'h264_qsv':
      return 'Intel Quick Sync (hardware)';
    case 'h264_amf':
      return 'AMD AMF (hardware)';
    case 'h264_d3d12va':
      return 'Direct3D 12 (hardware)';
    case 'h264_mf':
      return 'Windows Media Foundation';
    case 'h264_vaapi':
      return 'VA-API (hardware)';
    case 'libx264':
      return 'Software (x264)';
    default:
      return name || 'Auto';
  }
}

export async function registerStream(path: string, options: StreamOptions, owner?: string): Promise<string> {
  return invoke<string>('stream_register', { path, options, owner: owner ?? null });
}

export async function streamUrl(token: string, start: number, host?: string | null): Promise<StreamUrl> {
  return invoke<StreamUrl>('stream_url', { token, start, host: host ?? null });
}

export interface DownloadStatus {
  state: 'converting' | 'ready' | 'failed';
  progress: number;
  size: number;
  error: string | null;
}

/** How far a download MP4 (`format: 'mp4'`) has been converted. */
export async function downloadStatus(token: string): Promise<DownloadStatus> {
  return invoke<DownloadStatus>('stream_download_status', { token });
}

export function releaseStream(token: string) {
  void invoke('stream_release', { token }).catch(() => {});
}
