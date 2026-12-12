import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { Effect } from 'effect';
import { createMtprotoError } from '../src/telegram/mtproto/errors';

async function mediaCommand(
  binary: string,
  args: string[],
  file: File,
  outputLimit = 70 * 1024 * 1024,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      binary,
      args,
      { encoding: 'buffer', timeout: 90000, maxBuffer: outputLimit, killSignal: 'SIGKILL' },
      (error, out) => {
        if (error) reject(new Error('Could not process uploaded media'));
        else resolve(out);
      },
    );
    void pipeline(
      Readable.fromWeb(file.stream() as import('node:stream/web').ReadableStream<Uint8Array>),
      child.stdin!,
    ).catch(() => child.kill('SIGKILL'));
  });
}
function format(file: File) {
  const type = (file.type.split(';')[0] ?? '').toLowerCase();
  switch (type) {
    case 'image/jpeg':
      return 'jpeg_pipe';
    case 'image/png':
      return 'png_pipe';
    case 'image/webp':
      return 'webp_pipe';
    case 'video/mp4':
    case 'audio/mp4':
    case 'audio/x-m4a':
    case 'audio/3gpp':
    case 'video/3gpp':
    case 'video/quicktime':
      return 'mov';
    case 'video/webm':
    case 'audio/webm':
    case 'video/x-matroska':
      return 'matroska';
    case 'audio/ogg':
    case 'application/ogg':
      return 'ogg';
    case 'audio/wav':
    case 'audio/x-wav':
      return 'wav';
    case 'audio/amr':
      return 'amr';
    case 'audio/aac':
      return 'aac';
    case 'audio/mpeg':
      return 'mp3';
    default:
      throw new Error('Unsupported media encoding');
  }
}
const inputArgs = (file: File) => [
  '-v',
  'error',
  '-protocol_whitelist',
  'pipe',
  '-f',
  format(file),
  '-i',
  'pipe:0',
];
async function probe(file: File) {
  const out = await mediaCommand(
    'ffprobe',
    [
      ...inputArgs(file),
      '-show_entries',
      'stream=codec_type,width,height,duration:format=duration',
      '-of',
      'json',
    ],
    file,
    65536,
  );
  const result = JSON.parse(out.toString()) as {
    streams: { codec_type: string; width?: number; height?: number; duration?: string }[];
    format?: { duration?: string };
  };
  const stream = result.streams.find((s) => s.codec_type === 'video') ?? result.streams[0];
  if (!stream) throw new Error('No media stream');
  const width = stream.width ?? 0,
    height = stream.height ?? 0,
    duration = Number(stream.duration ?? result.format?.duration);
  if (width * height > 50_000_000) throw new Error('Media dimensions are too large');
  return { width, height, duration: Number.isFinite(duration) ? duration : 0 };
}
const transportError = () => createMtprotoError('protocol', 'Could not process uploaded media');
export const readVideoMetadata = (file: File) =>
  Effect.tryPromise({ try: () => probe(file), catch: transportError });
export const preparePhoto = (file: File) =>
  Effect.tryPromise({
    try: async () => {
      const { width, height } = await probe(file);
      if (!width || !height || Math.max(width, height) / Math.min(width, height) > 20)
        return undefined;
      if (file.type === 'image/jpeg' && file.size < 10_000_000 && Math.max(width, height) <= 2560)
        return file;
      const bytes = await mediaCommand(
        'ffmpeg',
        [
          ...inputArgs(file),
          '-frames:v',
          '1',
          '-vf',
          'scale=w=min(2560\\,iw):h=min(2560\\,ih):force_original_aspect_ratio=decrease',
          '-threads',
          '1',
          '-f',
          'mjpeg',
          'pipe:1',
        ],
        file,
        10_000_000,
      );
      return new File([new Uint8Array(bytes)], file.name.replace(/(?:\.[^.]+)?$/, '.jpg'), {
        type: 'image/jpeg',
      });
    },
    catch: transportError,
  });

export async function prepareRecording(file: File, kind: 'voice' | 'round-video') {
  await probe(file);
  const args =
    kind === 'voice'
      ? [
          '-map',
          '0:a:0',
          '-vn',
          '-ac',
          '1',
          '-ar',
          '48000',
          '-c:a',
          'libopus',
          '-b:a',
          '32k',
          '-f',
          'ogg',
        ]
      : [
          '-map',
          '0:v:0',
          '-map',
          '0:a?',
          '-vf',
          'crop=min(iw\\,ih):min(iw\\,ih),scale=384:384',
          '-c:v',
          'libx264',
          '-threads',
          '2',
          '-preset',
          'veryfast',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-movflags',
          'empty_moov+frag_keyframe',
          '-f',
          'mp4',
        ];
  // ffprobe needs a seekable source for some upload formats, so read the normalized duration
  // from ffmpeg's progress report on a separate descriptor.

  const { spawn } = await import('node:child_process');
  const result = await new Promise<{ output: Buffer; duration: number }>((resolve, reject) => {
    const proc = spawn(
      'ffmpeg',
      [...inputArgs(file), '-nostats', '-progress', 'pipe:3', ...args, 'pipe:1'],
      { stdio: ['pipe', 'pipe', 'ignore', 'pipe'] },
    );
    const chunks: Buffer[] = [];
    let size = 0,
      report = '';
    const deadline = setTimeout(() => proc.kill('SIGKILL'), 90000);
    void pipeline(
      Readable.fromWeb(file.stream() as import('node:stream/web').ReadableStream<Uint8Array>),
      proc.stdin!,
    ).catch(() => proc.kill('SIGKILL'));
    proc.stdout!.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) proc.kill('SIGKILL');
      else chunks.push(chunk);
    });
    proc.stdio[3]?.on('data', (chunk) => {
      report = (report + String(chunk)).slice(-8192);
    });
    proc.on('error', (err) => {
      clearTimeout(deadline);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(deadline);
      const duration =
        Number(Array.from(report.matchAll(/^out_time_us=(\d+)$/gm)).at(-1)?.[1]) / 1e6;
      if (code !== 0 || !Number.isFinite(duration) || duration <= 0) {
        reject(new Error('Could not encode recording'));
        return;
      }
      resolve({ output: Buffer.concat(chunks), duration });
    });
  });
  const extension = kind === 'voice' ? 'ogg' : 'mp4';
  return {
    file: new File([new Uint8Array(result.output)], 'recording.' + extension, {
      type: kind === 'voice' ? 'audio/ogg' : 'video/mp4',
    }),
    recording: {
      kind,
      duration: result.duration,
      ...(kind === 'round-video' && { width: 384, height: 384 }),
    },
  };
}
