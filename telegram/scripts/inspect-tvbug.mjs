import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import { unpackValidatedTvBug } from '../src/debug/tvbugZip.ts';

const FORMAT = 'televecha-debug';
const VERSION = 2;
const REQUIRED_FILES = new Set(['manifest.json', 'snapshot.v2.json', 'trace.v2.ndjson']);
const FILE_LIMITS = new Map([
  ['manifest.json', 256 * 1024],
  ['snapshot.v2.json', 8 * 1024 * 1024],
  ['trace.v2.ndjson', 1024 * 1024],
]);
const MAX_COMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 10 * 1024 * 1024;
const MAX_TRACE_EVENTS = 300;
const MAX_JSON_COLLECTION_ITEMS = 100_000;
const MAX_JSON_DEPTH = 64;
const MAX_CALLBACK_DATA_LENGTH = 1024 * 1024;
const MAX_SYNTHETIC_ATTACHMENT_BYTES = 256 * 1024 * 1024;
const MAX_VIEWPORT_EDGE = 8_192;
const MAX_DEVICE_EDGE = 16_384;
const MAX_DEVICE_PIXELS = 32 * 1024 * 1024;
const ZIP_END_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const ZIP_ENCRYPTED_FLAGS = 0x2041;
const ZIP_DATA_DESCRIPTOR_FLAG = 0x0008;
const FORBIDDEN_KEYS = new Set(
  [
    'accesshash',
    'apikey',
    'apihash',
    'auth',
    'authkey',
    'blob',
    'bytes',
    'credential',
    'credentials',
    'filereference',
    'password',
    'phone',
    'phonenumber',
    'raw',
    'session',
    'token',
  ].map(normalizeKey),
);
const TRACE_KINDS = new Set(['ui', 'diagnostic']);

class TvBugInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TvBugInputError';
  }
}

function usage() {
  return 'Usage: vp run tvbug <report.tvbug>';
}

function parseArguments(argv) {
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) return { help: true };
  // Existing automation can still request noninteractive inspection explicitly.
  const args = argv.filter((value) => value !== '--headless');
  if (args.length !== 1 || args[0].startsWith('-')) throw new TvBugInputError(usage());
  return { bundlePath: resolve(args[0]) };
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireRecord(value, label) {
  if (!isRecord(value)) throw new TvBugInputError(`${label} must contain a JSON object.`);
  return value;
}

function requireFiniteNumber(value, label, { integer = false, minimum } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TvBugInputError(`${label} must be a finite number.`);
  }
  if (integer && !Number.isSafeInteger(value)) {
    throw new TvBugInputError(`${label} must be a safe integer.`);
  }
  if (minimum !== undefined && value < minimum) {
    throw new TvBugInputError(`${label} must be at least ${minimum}.`);
  }
  return value;
}

function validateJsonNumbers(value, label) {
  const stack = [{ value, path: label, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const current = stack.pop();
    nodes += 1;
    if (nodes > 1_000_000) {
      throw new TvBugInputError(`${label} has too many JSON values.`);
    }
    if (current.depth > MAX_JSON_DEPTH) {
      throw new TvBugInputError(`${current.path} is nested too deeply.`);
    }
    if (typeof current.value === 'number' && !Number.isFinite(current.value)) {
      throw new TvBugInputError(`${current.path} contains a non-finite number.`);
    }
    if (Array.isArray(current.value)) {
      if (current.value.length > MAX_JSON_COLLECTION_ITEMS) {
        throw new TvBugInputError(`${current.path} contains too many items.`);
      }
      for (let index = 0; index < current.value.length; index += 1) {
        stack.push({
          value: current.value[index],
          path: `${current.path}[${index}]`,
          depth: current.depth + 1,
        });
      }
    } else if (isRecord(current.value)) {
      const entries = Object.entries(current.value);
      if (entries.length > MAX_JSON_COLLECTION_ITEMS) {
        throw new TvBugInputError(`${current.path} contains too many fields.`);
      }
      for (const [key, child] of entries) {
        if (isForbiddenField(key, child)) {
          throw new TvBugInputError(`${current.path}.${key} is forbidden in a .tvbug bundle.`);
        }
        const normalized = normalizeKey(key);
        if (
          normalized === 'url' &&
          (typeof child !== 'string' ||
            !/^https:\/\/example\.invalid\/[a-z0-9-]+:\d+$/u.test(child))
        ) {
          throw new TvBugInputError(`${current.path}.${key} contains an unsafe URL.`);
        }
        if (
          normalized === 'datalength' &&
          requireFiniteNumber(child, `${current.path}.${key}`, { integer: true, minimum: 0 }) >
            MAX_CALLBACK_DATA_LENGTH
        ) {
          throw new TvBugInputError(`${current.path}.${key} exceeds the callback data limit.`);
        }
        stack.push({ value: child, path: `${current.path}.${key}`, depth: current.depth + 1 });
      }
    }
  }
}

function inspectZipArchive(archive) {
  const minimumEndOffset = Math.max(0, archive.byteLength - 22 - 65_535);
  let endOffset = -1;
  for (let offset = archive.byteLength - 22; offset >= minimumEndOffset; offset -= 1) {
    if (readUint32(archive, offset) !== ZIP_END_SIGNATURE) continue;
    const commentLength = readUint16(archive, offset + 20);
    if (offset + 22 + commentLength === archive.byteLength) {
      endOffset = offset;
      break;
    }
  }
  if (endOffset < 0) throw new TvBugInputError('Cannot find a valid ZIP end record.');

  const diskNumber = readUint16(archive, endOffset + 4);
  const centralDisk = readUint16(archive, endOffset + 6);
  const entriesOnDisk = readUint16(archive, endOffset + 8);
  const entryCount = readUint16(archive, endOffset + 10);
  const centralSize = readUint32(archive, endOffset + 12);
  const centralOffset = readUint32(archive, endOffset + 16);
  if (
    diskNumber !== 0 ||
    centralDisk !== 0 ||
    entriesOnDisk !== entryCount ||
    entryCount === 0xffff ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff
  ) {
    throw new TvBugInputError('Multi-disk and ZIP64 .tvbug archives are not supported.');
  }
  if (entryCount !== REQUIRED_FILES.size) {
    throw new TvBugInputError(
      `The .tvbug bundle must contain exactly ${REQUIRED_FILES.size} files.`,
    );
  }
  if (centralOffset + centralSize !== endOffset) {
    throw new TvBugInputError('The ZIP central directory is malformed.');
  }

  const seen = new Set();
  const entries = [];
  let totalSize = 0;
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > endOffset || readUint32(archive, offset) !== ZIP_CENTRAL_SIGNATURE) {
      throw new TvBugInputError('The ZIP central directory is malformed.');
    }
    const flags = readUint16(archive, offset + 8);
    const compression = readUint16(archive, offset + 10);
    const crc32 = readUint32(archive, offset + 16);
    const compressedSize = readUint32(archive, offset + 20);
    const originalSize = readUint32(archive, offset + 24);
    const nameLength = readUint16(archive, offset + 28);
    const extraLength = readUint16(archive, offset + 30);
    const commentLength = readUint16(archive, offset + 32);
    const startDisk = readUint16(archive, offset + 34);
    const localOffset = readUint32(archive, offset + 42);
    const nextOffset = offset + 46 + nameLength + extraLength + commentLength;
    if (nextOffset > endOffset) {
      throw new TvBugInputError('The ZIP central directory is truncated.');
    }
    const name = readArchiveName(archive, offset + 46, nameLength);
    if (!REQUIRED_FILES.has(name) || name.includes('/') || name.includes('\\')) {
      throw new TvBugInputError(`Unexpected path in .tvbug bundle: ${name}`);
    }
    if (seen.has(name)) throw new TvBugInputError(`Duplicate path in .tvbug bundle: ${name}`);
    if (startDisk !== 0) {
      throw new TvBugInputError(`${name} is stored on an unsupported ZIP disk.`);
    }
    if ((flags & ZIP_ENCRYPTED_FLAGS) !== 0) {
      throw new TvBugInputError(`${name} uses unsupported ZIP encryption.`);
    }
    if ((flags & ZIP_DATA_DESCRIPTOR_FLAG) !== 0) {
      throw new TvBugInputError(`${name} uses an unsupported ZIP data descriptor.`);
    }
    if (compression !== 0 && compression !== 8) {
      throw new TvBugInputError(`${name} uses an unsupported ZIP compression method.`);
    }
    const limit = FILE_LIMITS.get(name);
    if (originalSize > limit) throw new TvBugInputError(`${name} exceeds its size limit.`);
    totalSize += originalSize;
    if (totalSize > MAX_UNCOMPRESSED_BYTES) {
      throw new TvBugInputError('The uncompressed .tvbug bundle exceeds 10 MiB.');
    }

    const local = inspectLocalZipEntry(archive, {
      centralOffset,
      compressedSize,
      compression,
      crc32,
      flags,
      localOffset,
      name,
      originalSize,
    });
    entries.push({
      compressedSize,
      compression,
      crc32,
      localOffset,
      name,
      originalSize,
      dataEnd: local.dataEnd,
    });
    seen.add(name);
    offset = nextOffset;
  }
  if (offset !== endOffset || seen.size !== REQUIRED_FILES.size) {
    throw new TvBugInputError('The ZIP central directory is malformed.');
  }

  entries.sort((left, right) => left.localOffset - right.localOffset);
  let expectedOffset = 0;
  for (const entry of entries) {
    if (entry.localOffset !== expectedOffset) {
      throw new TvBugInputError('The ZIP contains overlapping, hidden, or padded file data.');
    }
    expectedOffset = entry.dataEnd;
  }
  if (expectedOffset !== centralOffset) {
    throw new TvBugInputError('The ZIP contains unlisted file data.');
  }
}

function inspectLocalZipEntry(archive, expected) {
  const offset = expected.localOffset;
  if (offset + 30 > expected.centralOffset || readUint32(archive, offset) !== ZIP_LOCAL_SIGNATURE) {
    throw new TvBugInputError(`${expected.name} has a malformed local ZIP header.`);
  }
  const flags = readUint16(archive, offset + 6);
  const compression = readUint16(archive, offset + 8);
  const crc32 = readUint32(archive, offset + 14);
  const compressedSize = readUint32(archive, offset + 18);
  const originalSize = readUint32(archive, offset + 22);
  const nameLength = readUint16(archive, offset + 26);
  const extraLength = readUint16(archive, offset + 28);
  const dataOffset = offset + 30 + nameLength + extraLength;
  if (dataOffset > expected.centralOffset) {
    throw new TvBugInputError(`${expected.name} has a truncated local ZIP header.`);
  }
  const name = readArchiveName(archive, offset + 30, nameLength);
  if (
    name !== expected.name ||
    flags !== expected.flags ||
    compression !== expected.compression ||
    crc32 !== expected.crc32 ||
    compressedSize !== expected.compressedSize ||
    originalSize !== expected.originalSize
  ) {
    throw new TvBugInputError(`${expected.name} has inconsistent ZIP metadata.`);
  }
  const dataEnd = dataOffset + compressedSize;
  if (dataEnd > expected.centralOffset) {
    throw new TvBugInputError(`${expected.name} has truncated ZIP data.`);
  }
  return { dataEnd };
}

function readUint16(bytes, offset) {
  if (offset < 0 || offset + 2 > bytes.byteLength) return -1;
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUint32(bytes, offset) {
  if (offset < 0 || offset + 4 > bytes.byteLength) return -1;
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function readArchiveName(bytes, offset, length) {
  if (length > 256 || offset < 0 || offset + length > bytes.byteLength) {
    throw new TvBugInputError('The ZIP contains an invalid file name.');
  }
  let result = '';
  for (let index = 0; index < length; index += 1) {
    const value = bytes[offset + index];
    if (value > 0x7f) throw new TvBugInputError('The ZIP contains a non-ASCII file name.');
    result += String.fromCharCode(value);
  }
  return result;
}

function decodeUtf8(bytes, fileName) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new TvBugInputError(`${fileName} is not valid UTF-8: ${errorMessage(error)}`);
  }
}

function parseJson(bytes, fileName) {
  const source = decodeUtf8(bytes, fileName);
  try {
    return JSON.parse(source);
  } catch (error) {
    throw new TvBugInputError(`${fileName} contains malformed JSON: ${errorMessage(error)}`);
  }
}

function validateManifest(value) {
  const manifest = requireRecord(value, 'manifest.json');
  if (manifest.format !== FORMAT || manifest.version !== VERSION) {
    throw new TvBugInputError(`Unsupported .tvbug format: expected ${FORMAT} version ${VERSION}.`);
  }

  requireRecord(manifest.producer, 'manifest.json producer');
  const capture = requireRecord(manifest.capture, 'manifest.json capture');
  requireFiniteNumber(capture.durationMs, 'manifest.json capture.durationMs', { minimum: 0 });
  requireFiniteNumber(capture.tabCount, 'manifest.json capture.tabCount', {
    integer: true,
    minimum: 1,
  });
  if (typeof capture.complete !== 'boolean' || typeof capture.truncated !== 'boolean') {
    throw new TvBugInputError('manifest.json capture flags must be booleans.');
  }

  const privacy = requireRecord(manifest.privacy, 'manifest.json privacy');
  if (
    privacy.profile !== 'account-free-v2' ||
    privacy.rawText !== false ||
    privacy.rawMedia !== false ||
    privacy.stableIdentifiers !== false ||
    privacy.authMaterial !== false
  ) {
    throw new TvBugInputError('The bundle does not declare the account-free-v2 privacy profile.');
  }

  if (manifest.environment !== undefined) {
    const environment = requireRecord(manifest.environment, 'manifest.json environment');
    if (environment.viewport !== undefined) {
      if (
        !Array.isArray(environment.viewport) ||
        environment.viewport.length !== 2 ||
        environment.viewport.some(
          (part) => !Number.isSafeInteger(part) || part < 1 || part > MAX_VIEWPORT_EDGE,
        )
      ) {
        throw new TvBugInputError('manifest.json environment.viewport is invalid.');
      }
    }
    if (environment.deviceScaleFactor !== undefined) {
      const scale = requireFiniteNumber(
        environment.deviceScaleFactor,
        'manifest.json environment.deviceScaleFactor',
        { minimum: 0.1 },
      );
      if (scale > 10) {
        throw new TvBugInputError(
          'manifest.json environment.deviceScaleFactor must not exceed 10.',
        );
      }
    }
    if (environment.viewport !== undefined) {
      const scale = environment.deviceScaleFactor ?? 1;
      const [width, height] = environment.viewport;
      if (
        width > MAX_VIEWPORT_EDGE ||
        height > MAX_VIEWPORT_EDGE ||
        width * scale > MAX_DEVICE_EDGE ||
        height * scale > MAX_DEVICE_EDGE ||
        width * height * scale * scale > MAX_DEVICE_PIXELS
      ) {
        throw new TvBugInputError(
          'manifest.json viewport and device scale exceed the safe inspection limit.',
        );
      }
    }
    if (
      environment.colorScheme !== undefined &&
      environment.colorScheme !== 'light' &&
      environment.colorScheme !== 'dark'
    ) {
      throw new TvBugInputError('manifest.json environment.colorScheme is invalid.');
    }
    if (environment.reducedMotion !== undefined && typeof environment.reducedMotion !== 'boolean') {
      throw new TvBugInputError('manifest.json environment.reducedMotion must be a boolean.');
    }
    if (environment.timezoneOffsetMinutes !== undefined) {
      const offset = requireFiniteNumber(
        environment.timezoneOffsetMinutes,
        'manifest.json environment.timezoneOffsetMinutes',
        { integer: true },
      );
      if (offset < -840 || offset > 720) {
        throw new TvBugInputError(
          'manifest.json environment.timezoneOffsetMinutes is outside the supported range.',
        );
      }
    }
    if (environment.timezone !== undefined) {
      if (
        typeof environment.timezone !== 'string' ||
        environment.timezone.length > 100 ||
        !isValidTimezone(environment.timezone)
      ) {
        throw new TvBugInputError('manifest.json environment.timezone is invalid.');
      }
    }
    if (environment.locale !== undefined) {
      if (typeof environment.locale !== 'string' || environment.locale.length > 100) {
        throw new TvBugInputError('manifest.json environment.locale is invalid.');
      }
      try {
        new Intl.Locale(environment.locale);
      } catch {
        throw new TvBugInputError('manifest.json environment.locale is invalid.');
      }
    }
  }
  validateJsonNumbers(manifest, 'manifest.json');
  return manifest;
}

function validateState(value) {
  const state = requireRecord(value, 'snapshot.v2.json');
  if (state.version !== VERSION) {
    throw new TvBugInputError(`snapshot.v2.json must use version ${VERSION}.`);
  }
  requireFiniteNumber(state.epoch, 'snapshot.v2.json epoch', { integer: true, minimum: 0 });
  if (!Array.isArray(state.dialogs) || !Array.isArray(state.messages)) {
    throw new TvBugInputError('snapshot.v2.json must contain dialogs and messages arrays.');
  }
  if (
    !isRecord(state.histories) ||
    !isRecord(state.drafts) ||
    !isRecord(state.draftMetrics) ||
    !isRecord(state.draftRevisions) ||
    !Array.isArray(state.pending) ||
    !isRecord(state.pinnedMessages) ||
    !isRecord(state.groupMembers) ||
    !isRecord(state.workspace) ||
    !isRecord(state.runtime)
  ) {
    throw new TvBugInputError('snapshot.v2.json is missing snapshot state collections.');
  }
  for (const [label, collection] of [
    ['dialogs', state.dialogs],
    ['messages', state.messages],
    ['pending', state.pending],
  ]) {
    if (collection.length > 100_000) {
      throw new TvBugInputError(`snapshot.v2.json ${label} exceeds 100,000 items.`);
    }
  }
  let attachmentBytes = 0;
  state.pending.forEach((pending, index) => {
    const record = requireRecord(pending, `snapshot.v2.json pending[${index}]`);
    if (record.attachment !== undefined) {
      attachmentBytes += validateAttachmentBytes(
        record.attachment,
        `snapshot.v2.json pending[${index}].attachment`,
      );
    }
    if (record.album !== undefined) {
      const album = requireRecord(record.album, `snapshot.v2.json pending[${index}].album`);
      if (!Array.isArray(album.attachments)) {
        throw new TvBugInputError(
          `snapshot.v2.json pending[${index}].album.attachments must be an array.`,
        );
      }
      for (
        let attachmentIndex = 0;
        attachmentIndex < album.attachments.length;
        attachmentIndex += 1
      ) {
        attachmentBytes += validateAttachmentBytes(
          album.attachments[attachmentIndex],
          `snapshot.v2.json pending[${index}].album.attachments[${attachmentIndex}]`,
        );
      }
    }
    if (attachmentBytes > MAX_SYNTHETIC_ATTACHMENT_BYTES) {
      throw new TvBugInputError(
        'snapshot.v2.json pending attachments exceed the 256 MiB aggregate placeholder limit.',
      );
    }
  });
  validateJsonNumbers(state, 'snapshot.v2.json');
  return state;
}

function validateAttachmentBytes(value, label) {
  const attachment = requireRecord(value, label);
  const byteSize = requireFiniteNumber(attachment.byteSize, `${label}.byteSize`, {
    integer: true,
    minimum: 0,
  });
  if (byteSize > MAX_SYNTHETIC_ATTACHMENT_BYTES) {
    throw new TvBugInputError(`${label}.byteSize exceeds the 256 MiB materialization limit.`);
  }
  return byteSize;
}

function parseTrace(bytes) {
  const source = decodeUtf8(bytes, 'trace.v2.ndjson');
  const lines = source.split(/\n/u);
  while (lines.length && lines.at(-1)?.trim() === '') lines.pop();
  if (lines.length > MAX_TRACE_EVENTS) {
    throw new TvBugInputError(
      `trace.v2.ndjson exceeds ${MAX_TRACE_EVENTS.toLocaleString('en-US')} events.`,
    );
  }

  const trace = [];
  let previousSequence = -1;
  let previousTime = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const label = `trace.v2.ndjson:${index + 1}`;
    const line = lines[index];
    if (!line.trim()) throw new TvBugInputError(`${label} is blank.`);
    let value;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw new TvBugInputError(`${label} contains malformed JSON: ${errorMessage(error)}`);
    }
    const event = requireRecord(value, label);
    const sequence = requireFiniteNumber(event.seq, `${label} seq`, { integer: true, minimum: 0 });
    const time = requireFiniteNumber(event.tMs, `${label} tMs`, { minimum: 0 });
    if (sequence <= previousSequence) {
      throw new TvBugInputError(`${label} seq must increase.`);
    }
    if (time < previousTime) {
      throw new TvBugInputError(`${label} tMs must not move backwards.`);
    }
    if (!TRACE_KINDS.has(event.kind)) {
      throw new TvBugInputError(`${label} has an unknown event kind.`);
    }
    validateJsonNumbers(event, label);
    trace.push(event);
    previousSequence = sequence;
    previousTime = time;
  }
  return trace;
}

async function readBundle(bundlePath) {
  let metadata;
  try {
    metadata = await stat(bundlePath);
  } catch (error) {
    throw new TvBugInputError(`Cannot read ${bundlePath}: ${errorMessage(error)}`);
  }
  if (!metadata.isFile()) throw new TvBugInputError(`${bundlePath} is not a file.`);
  if (metadata.size === 0) throw new TvBugInputError('The .tvbug bundle is empty.');
  if (metadata.size > MAX_COMPRESSED_BYTES) {
    throw new TvBugInputError('The compressed .tvbug bundle exceeds 8 MiB.');
  }

  let archive;
  try {
    archive = await readFile(bundlePath);
  } catch (error) {
    throw new TvBugInputError(`Cannot read ${bundlePath}: ${errorMessage(error)}`);
  }
  if (archive.byteLength > MAX_COMPRESSED_BYTES) {
    throw new TvBugInputError('The compressed .tvbug bundle exceeds 8 MiB.');
  }
  inspectZipArchive(archive);
  let files;
  try {
    files = unpackValidatedTvBug(archive);
  } catch (error) {
    throw new TvBugInputError(errorMessage(error));
  }

  for (const fileName of REQUIRED_FILES) {
    if (!(files[fileName] instanceof Uint8Array)) {
      throw new TvBugInputError(`Missing ${fileName} in .tvbug bundle.`);
    }
    if (files[fileName].byteLength > FILE_LIMITS.get(fileName)) {
      throw new TvBugInputError(`${fileName} exceeds its size limit.`);
    }
  }

  const manifest = validateManifest(parseJson(files['manifest.json'], 'manifest.json'));
  const snapshot = validateState(parseJson(files['snapshot.v2.json'], 'snapshot.v2.json'));
  const trace = parseTrace(files['trace.v2.ndjson']);
  return { manifest, snapshot, trace };
}

function isValidTimezone(timezone) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone }).format(0);
    return true;
  } catch {
    return false;
  }
}

function errorMessage(error) {
  return terminalText(error instanceof Error ? error.message : String(error));
}

function terminalText(value) {
  let result = '';
  for (const character of String(value)) {
    const codePoint = character.codePointAt(0);
    result +=
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      codePoint === 0x200e ||
      codePoint === 0x200f ||
      (codePoint >= 0x202a && codePoint <= 0x202e) ||
      (codePoint >= 0x2066 && codePoint <= 0x2069)
        ? ' '
        : character;
  }
  return result;
}

function normalizeKey(value) {
  return value.replace(/[^a-z0-9]/giu, '').toLowerCase();
}

function isForbiddenField(key, value) {
  const normalized = normalizeKey(key);
  if (
    (normalized === 'authmaterial' || normalized === 'rawtext' || normalized === 'rawmedia') &&
    value === false
  ) {
    return false;
  }
  if (normalized === 'requestphonenumber' && typeof value === 'boolean') return false;
  if (FORBIDDEN_KEYS.has(normalized)) return true;
  return [
    'accesshash',
    'apikey',
    'apihash',
    'auth',
    'credential',
    'filereference',
    'password',
    'phone',
    'secret',
    'session',
    'token',
  ].some((fragment) => normalized.includes(fragment));
}

async function runInspection(options) {
  const bundle = await readBundle(options.bundlePath);
  console.info(
    `Loaded ${terminalText(options.bundlePath)} with ${bundle.trace.length} trace events.`,
  );
  console.info('Snapshot status: valid.');
  return 0;
}

let exitCode = 0;
try {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.info(usage());
  } else {
    exitCode = await runInspection(options);
  }
} catch (error) {
  console.error(`Snapshot inspection failed: ${errorMessage(error)}`);
  if (error instanceof TvBugInputError) console.error(usage());
  exitCode = 1;
}
process.exitCode = exitCode;
