import { execFile } from 'child_process';
import { promisify } from 'util';
import { promises as fs } from 'fs';
import { env } from '../../config/env';

const execFileAsync = promisify(execFile);
const ffmpegPath = env.RECORDING_FFMPEG_PATH || 'ffmpeg';

function resolveFfprobePath(): string {
  if (/ffmpeg\.exe$/i.test(ffmpegPath)) return ffmpegPath.replace(/ffmpeg\.exe$/i, 'ffprobe.exe');
  if (/ffmpeg$/i.test(ffmpegPath)) return ffmpegPath.replace(/ffmpeg$/i, 'ffprobe');
  return 'ffprobe';
}

/** Read media duration in whole seconds via ffprobe. Returns 0 if unavailable. */
export async function probeDurationSeconds(filePath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(
      resolveFfprobePath(),
      [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { maxBuffer: 1024 * 1024 },
    );
    const secs = Math.round(parseFloat(String(stdout).trim()));
    return Number.isFinite(secs) && secs > 0 ? secs : 0;
  } catch {
    return 0;
  }
}

/**
 * WebM → web-optimised MP4.
 *
 * Key improvements over the previous flags:
 *
 * - `-movflags +faststart` — index (moov) at the front: playback starts
 *   before the whole file is downloaded.
 * - 1280px max width, 15 fps, CRF 29, preset medium, `main` profile, 0.75 Mbps peak — sized
 *   for meeting grids so files stay small and stream on slow links.
 * - Keyframe every 2 s (`-g 30` at 15 fps, no scene-cut keyframes) — fast seeking.
 * - Mono 64 kbps AAC — speech.
 * - `-threads 0` — use all cores.
 */
export async function convertToMp4(inputWebm: string, outputMp4: string): Promise<void> {
  await execFileAsync(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel', 'error',
      '-y',
      '-fflags', '+genpts',
      '-i', inputWebm,

      // ── Video ──────────────────────────────────────────────────────────────
      // Meeting grids are mostly static: 1280px wide (shared screens stay
      // readable) at 15 fps — talking heads and slides look the same as at
      // 25 fps for ~40% fewer bytes, so downloads and playback start sooner
      // on slow links. No `-tune zerolatency` (that is for live streams; it
      // disables compression tools). `main` profile is supported by every
      // current browser/phone and beats baseline by ~15%.
      '-vf', "scale='min(1280,iw)':-2,fps=15",
      '-c:v', 'libx264',
      // 'medium' makes files ~15-20% smaller than 'veryfast'. It is slower, but
      // the recording is already playable (quick remux) while this runs.
      '-preset', 'medium',
      '-crf', '29',
      '-profile:v', 'main',
      '-level', '4.0',
      '-pix_fmt', 'yuv420p',
      // Keyframe every 2 s → fast, accurate seeking.
      '-g', '30',
      '-keyint_min', '15',
      '-sc_threshold', '0',
      // Cap peak bitrate so playback never needs more than ~0.8 Mbps and
      // keeps up on a ~1 Mbps connection.
      '-maxrate', '750k',
      '-bufsize', '1500k',

      // ── Audio ──────────────────────────────────────────────────────────────
      // Speech: mono 64 kbps AAC is clear and a third of the previous size.
      '-c:a', 'aac',
      '-b:a', '64k',
      '-ar', '48000',
      '-ac', '1',

      // ── Container ─────────────────────────────────────────────────────────
      // +faststart moves the moov atom to the front — browser can play
      // before downloading the full file (critical for large recordings).
      '-movflags', '+faststart',
      '-threads', '0',

      outputMp4,
    ],
    { maxBuffer: 20 * 1024 * 1024 },
  );
}

/**
 * Fast WebM → WebM remux (no re-encode). MediaRecorder output has no duration
 * or seek index; copying the streams into a fresh container adds both, so the
 * recording plays and seeks in seconds — long before the MP4 transcode ends.
 */
export function remuxArgs(inputWebm: string, outputWebm: string): string[] {
  return [
    '-hide_banner',
    '-loglevel', 'error',
    '-y',
    '-fflags', '+genpts',
    '-i', inputWebm,
    '-map', '0',
    '-c', 'copy',
    '-f', 'webm',
    outputWebm,
  ];
}

export async function remuxWebm(inputWebm: string, outputWebm: string): Promise<void> {
  await execFileAsync(ffmpegPath, remuxArgs(inputWebm, outputWebm), {
    maxBuffer: 4 * 1024 * 1024,
  });
}

/**
 * Extract the first video frame as a JPEG poster image.
 *
 * Called once after transcoding and cached on disk next to the MP4.
 * If extraction fails (e.g. audio-only file) we silently skip — the player
 * will still work without a poster.
 */
export async function extractPosterFrame(
  mp4Path: string,
  posterPath: string,
): Promise<boolean> {
  try {
    await execFileAsync(
      ffmpegPath,
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        '-ss', '0.5',          // seek 0.5 s in to avoid a black first frame
        '-i', mp4Path,
        '-frames:v', '1',
        '-vf', 'scale=640:-1', // thumbnail width 640 px, preserve aspect ratio
        '-q:v', '4',           // JPEG quality (2 = best, 31 = worst)
        posterPath,
      ],
      { maxBuffer: 4 * 1024 * 1024 },
    );
    // Verify the output file actually exists and has content
    const st = await fs.stat(posterPath);
    return st.size > 0;
  } catch {
    return false;
  }
}
