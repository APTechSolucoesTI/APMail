import { createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import * as yauzl from 'yauzl';
import { MAIL_MESSAGE_MAX_BYTES, MAIL_ARCHIVE_MAX_BYTES, mailArchiveFormat } from '@apmail/shared';
import { mailText } from '../lib/mail-text.js';

export type ArchiveMessage = { raw: Buffer; folder: string };
/** A message (or, with scope 'folder', a folder) that could not be read. A message failure
 * keeps its position so resume checkpoints stay aligned; a folder failure takes none. */
export type ArchiveFailure = {
  folder: string;
  error: { reason: string; subject: string; scope?: 'folder' };
};
export type ArchiveItem = ArchiveMessage | ArchiveFailure;
export type ArchiveReadOptions = {
  /** Positions already processed (resume): read without converting or yielding them. */
  skip?: number;
  /** Called while long stretches produce nothing (skipping already imported positions). */
  onHeartbeat?: () => void;
};
export const isArchiveFailure = (item: ArchiveItem): item is ArchiveFailure => 'error' in item;
/** Whether the item takes a message position (everything except folder-level failures). */
export const takesPosition = (item: ArchiveItem) =>
  !isArchiveFailure(item) || item.error.scope !== 'folder';
const failure = (
  folder: string,
  reason: string,
  subject = '',
  scope?: 'folder',
): ArchiveFailure => ({
  folder,
  error: { reason, subject, ...(scope ? { scope } : {}) },
});
const MESSAGE_TOO_LARGE = 'message_too_large';
export async function* byteLines(
  stream: Readable,
  maxBytes = MAIL_MESSAGE_MAX_BYTES,
): AsyncGenerator<Buffer> {
  let parts: Buffer[] = [],
    size = 0;
  for await (const value of stream) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline + 1;
      const part = chunk.subarray(start, end);
      size += part.length;
      if (size > maxBytes) throw new Error('Uma linha do arquivo excede o limite de leitura.');
      parts.push(part);
      start = end;
      if (newline >= 0) {
        const line = parts.length === 1 ? parts[0]! : Buffer.concat(parts, size);
        parts = [];
        size = 0;
        yield line;
      }
    }
  }
  if (size) yield Buffer.concat(parts, size);
}
class MessageTooLarge extends Error {}
async function boundedBuffer(stream: Readable) {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const value of stream) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    total += chunk.length;
    if (total > MAIL_MESSAGE_MAX_BYTES) throw new MessageTooLarge('Uma mensagem excede 50 MiB.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
/** mboxrd reader. A message above 50 MiB is reported as a failure and skipped up to the
 * next separator; it never aborts the remaining messages. */
export async function* mboxMessages(
  stream: Readable,
  folder = 'Importados',
): AsyncGenerator<ArchiveItem> {
  let chunks: Buffer[] = [],
    size = 0,
    started = false,
    oversized = false;
  const flush = function* (): Generator<ArchiveItem> {
    if (oversized) yield failure(folder, MESSAGE_TOO_LARGE);
    else if (size) yield { raw: Buffer.concat(chunks), folder };
    chunks = [];
    size = 0;
    oversized = false;
  };
  for await (const line of byteLines(stream)) {
    if (line.subarray(0, 5).toString('ascii') === 'From ') {
      if (started) yield* flush();
      started = true;
      continue;
    }
    if (!started) {
      if (line.toString('ascii').trim()) throw new Error('MBOX sem separador inicial.');
      continue;
    }
    if (oversized) continue;
    const unquoted = /^>+From /.test(line.toString('latin1')) ? line.subarray(1) : line;
    size += unquoted.length;
    if (size > MAIL_MESSAGE_MAX_BYTES) {
      oversized = true;
      chunks = [];
      continue;
    }
    chunks.push(unquoted);
  }
  if (started) yield* flush();
}
async function* textMessages(
  stream: Readable,
  format: string,
  folder: string,
): AsyncGenerator<ArchiveItem> {
  if (format === 'mbox') {
    yield* mboxMessages(stream, folder);
    return;
  }
  let raw = await boundedBuffer(stream);
  if (format === 'emlx') {
    const end = raw.indexOf(10),
      size = Number(raw.subarray(0, end).toString('ascii').trim());
    if (end < 1 || !Number.isSafeInteger(size) || size <= 0 || raw.length < end + 1 + size)
      throw new Error('Arquivo EMLX inválido.');
    raw = raw.subarray(end + 1, end + 1 + size);
  }
  if (!/^[\w-]+:/.test(raw.subarray(0, 1024).toString('latin1')))
    throw new Error('Mensagem sem cabeçalhos MIME válidos.');
  yield { raw, folder };
}
async function* zipMessages(
  filename: string,
  onFolder?: (folder: string) => void,
): AsyncGenerator<ArchiveItem> {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.open(filename, { lazyEntries: true, validateEntrySizes: true }, (error, file) =>
      error || !file ? reject(error ?? new Error('ZIP inválido.')) : resolve(file),
    ),
  );
  let inflated = 0,
    count = 0;
  try {
    for (;;) {
      const entry = await new Promise<yauzl.Entry | null>((resolve, reject) => {
        const onEntry = (entry: yauzl.Entry) => {
            cleanup();
            resolve(entry);
          },
          onEnd = () => {
            cleanup();
            resolve(null);
          },
          onError = (error: Error) => {
            cleanup();
            reject(error);
          };
        const cleanup = () => {
          zip.off('entry', onEntry);
          zip.off('end', onEnd);
          zip.off('error', onError);
        };
        zip.once('entry', onEntry);
        zip.once('end', onEnd);
        zip.once('error', onError);
        zip.readEntry();
      });
      if (!entry) break;
      if (++count > 100000) throw new Error('ZIP excede 100.000 entradas.');
      if (
        entry.fileName.includes('\\') ||
        entry.fileName.startsWith('/') ||
        entry.fileName.split('/').some((p) => p === '..') ||
        ((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000
      )
        throw new Error('ZIP contém caminho ou link inválido.');
      if (entry.generalPurposeBitFlag & 1)
        throw new Error('ZIP protegido por senha não é suportado.');
      if (entry.fileName.endsWith('/')) {
        onFolder?.(entry.fileName.replace(/\/+$/, ''));
        continue;
      }
      const format = mailArchiveFormat(entry.fileName);
      if (!format || !['eml', 'emlx', 'mbox'].includes(format)) continue;
      const folder = dirname(entry.fileName) === '.' ? 'Importados' : dirname(entry.fileName);
      onFolder?.(folder);
      inflated += entry.uncompressedSize;
      if (inflated > MAIL_ARCHIVE_MAX_BYTES) throw new Error('ZIP descompactado excede 100 GiB.');
      if (format !== 'mbox' && entry.uncompressedSize > MAIL_MESSAGE_MAX_BYTES) {
        yield failure(folder, MESSAGE_TOO_LARGE, basename(entry.fileName));
        continue;
      }
      const stream = await new Promise<Readable>((resolve, reject) =>
        zip.openReadStream(entry, (error, stream) =>
          error || !stream ? reject(error ?? new Error('Entrada ZIP inválida.')) : resolve(stream),
        ),
      );
      try {
        yield* textMessages(stream, format, folder);
      } catch (error) {
        // One damaged EML/EMLX entry is recorded; the remaining entries still import.
        if (format === 'mbox') throw error;
        yield failure(
          folder,
          error instanceof MessageTooLarge ? MESSAGE_TOO_LARGE : 'invalid_message',
          basename(entry.fileName),
        );
      } finally {
        stream.destroy();
      }
    }
  } finally {
    zip.close();
  }
}
/** Converter output may run this far ahead of the database (bounded memory per import). */
const PFF_READ_AHEAD_BYTES = 32 * 1024 * 1024;
const PFF_MAX_LINE = Math.ceil((MAIL_MESSAGE_MAX_BYTES * 4) / 3) + 4096;
const PFF_SILENCE_MS = 30 * 60 * 1000;
type PffEnvelope = {
  folder?: string;
  mime?: string;
  kind?: 'folder' | 'error' | 'skip' | 'count';
  scope?: 'folder';
  reason?: string;
  subject?: string;
  messages?: number;
  bytes?: number;
};
/** Runs the PST/OST converter and yields its JSON envelopes. The converter keeps working
 * up to PFF_READ_AHEAD_BYTES ahead of the consumer, so conversion overlaps database writes. */
async function* pffEnvelopes(filename: string, args: string[]): AsyncGenerator<PffEnvelope> {
  const script = resolve(dirname(fileURLToPath(import.meta.url)), '../../scripts/read-pff.py');
  // No shell, no remote resources; the process emits only MIME envelopes over stdout.
  const child = spawn('python3', ['-I', script, filename, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let spawnError: Error | undefined;
  child.on('error', (value) => {
    spawnError = value;
  });
  let diagnostics = '';
  child.stderr.on('data', (value: Buffer) => {
    if (diagnostics.length < 2048) diagnostics += value.toString();
  });
  const completed = new Promise<number | null>((done) => child.once('close', done));
  const lines: Buffer[] = [];
  let queued = 0,
    partial: Buffer[] = [],
    partialSize = 0,
    ended = false,
    failed: Error | null = null,
    wake: (() => void) | null = null,
    timedOut = false;
  const notify = () => {
    const resume = wake;
    wake = null;
    resume?.();
  };
  let silence: NodeJS.Timeout;
  const arm = () => {
    clearTimeout(silence);
    silence = setTimeout(() => {
      // A paused stream means the converter is waiting for us, not stuck.
      if (child.stdout.isPaused()) return arm();
      timedOut = true;
      child.kill();
    }, PFF_SILENCE_MS);
  };
  arm();
  child.stdout.on('data', (chunk: Buffer) => {
    arm();
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline + 1;
      const part = chunk.subarray(start, end);
      partialSize += part.length;
      if (partialSize > PFF_MAX_LINE) {
        failed = new Error('Uma mensagem PST/OST excede 50 MiB.');
        child.kill();
        return notify();
      }
      partial.push(part);
      start = end;
      if (newline >= 0) {
        const line = partial.length === 1 ? partial[0]! : Buffer.concat(partial, partialSize);
        partial = [];
        partialSize = 0;
        lines.push(line);
        queued += line.length;
      }
    }
    if (queued > PFF_READ_AHEAD_BYTES) child.stdout.pause();
    notify();
  });
  child.stdout.once('end', () => {
    ended = true;
    notify();
  });
  child.stdout.once('error', (error) => {
    failed = error;
    notify();
  });
  try {
    for (;;) {
      const line = lines.shift();
      if (line) {
        queued -= line.length;
        if (queued < PFF_READ_AHEAD_BYTES / 2 && child.stdout.isPaused()) child.stdout.resume();
        if (line.length <= 1) continue;
        yield JSON.parse(line.toString('utf8')) as PffEnvelope;
        continue;
      }
      if (failed) throw failed;
      if (ended) break;
      await new Promise<void>((done) => {
        wake = done;
      });
    }
    const code = await completed;
    if (spawnError || code !== 0)
      throw new Error(
        timedOut
          ? 'O conversor PST/OST ficou 30 minutos sem produzir uma mensagem. Verifique o arquivo e retome a importação.'
          : spawnError?.message === 'spawn python3 ENOENT'
            ? 'Conversor PST/OST indisponível. Instale Python/pypff no worker.'
            : 'Não foi possível ler PST/OST. O arquivo pode estar corrompido, criptografado ou usar uma versão não suportada.',
      );
  } finally {
    clearTimeout(silence!);
    child.stdout.destroy();
    child.kill();
  }
}
async function* pffMessages(
  filename: string,
  onFolder?: (folder: string) => void,
  preserveEnumeration = false,
  options: ArchiveReadOptions = {},
): AsyncGenerator<ArchiveItem> {
  const args = [
    ...(preserveEnumeration ? ['--preserve-enumeration'] : []),
    ...(options.skip ? ['--skip=' + options.skip] : []),
  ];
  for await (const value of pffEnvelopes(filename, args)) {
    if (value.kind === 'folder' && typeof value.folder === 'string') {
      onFolder?.(value.folder);
      continue;
    }
    if (value.kind === 'skip') {
      options.onHeartbeat?.();
      continue;
    }
    if (value.kind === 'error') {
      yield failure(
        String(value.folder ?? ''),
        String(value.reason ?? 'conversion_failed').slice(0, 200),
        mailText(String(value.subject ?? '')).slice(0, 300),
        value.scope === 'folder' ? 'folder' : undefined,
      );
      continue;
    }
    if (typeof value.mime !== 'string' || typeof value.folder !== 'string')
      throw new Error('Conversão PST/OST inválida.');
    yield { folder: value.folder, raw: Buffer.from(value.mime, 'base64') };
  }
}
export type ArchiveAnalysis = { messages: number; bytes: bigint; folders: string[] };
/** Counts message positions and their approximate size. PST/OST are measured from the
 * Outlook message size without converting anything; other formats are read once. */
export async function analyzeMailArchive(
  filename: string,
  format: string,
  displayName: string,
  preserveEnumeration: boolean,
  progress: (state: { messages: number; bytes: bigint }) => Promise<void> | void,
): Promise<ArchiveAnalysis> {
  const paths = new Set<string>();
  const collect = (path: string) => {
    const value = mailText(path);
    if (path.length > 16384 || (!paths.has(value) && paths.size >= 100000))
      throw new Error('O arquivo excede o limite de estrutura de pastas.');
    paths.add(value);
  };
  let messages = 0,
    bytes = 0n;
  if (format === 'pst' || format === 'ost') {
    for await (const value of pffEnvelopes(filename, [
      '--count',
      ...(preserveEnumeration ? ['--preserve-enumeration'] : []),
    ])) {
      if (value.kind === 'folder' && typeof value.folder === 'string') collect(value.folder);
      if (value.kind === 'count') {
        messages += Number(value.messages ?? 0);
        bytes += BigInt(Math.max(0, Math.floor(Number(value.bytes ?? 0))));
        await progress({ messages, bytes });
      }
    }
  } else {
    let last = 0;
    for await (const item of readMailArchive(filename, format, displayName, collect)) {
      collect(item.folder);
      if (!takesPosition(item)) continue;
      messages++;
      if (!isArchiveFailure(item)) bytes += BigInt(item.raw.length);
      if (messages % 200 === 0 || Date.now() - last >= 2000) {
        last = Date.now();
        await progress({ messages, bytes });
      }
    }
  }
  return { messages, bytes, folders: [...paths] };
}
async function* skipped(
  items: AsyncGenerator<ArchiveItem>,
  skip: number,
  onHeartbeat?: () => void,
): AsyncGenerator<ArchiveItem> {
  let position = 0;
  for await (const item of items) {
    if (!takesPosition(item)) {
      yield item;
      continue;
    }
    position++;
    if (position <= skip) {
      if (position % 2000 === 0) onHeartbeat?.();
      continue;
    }
    yield item;
  }
}
export async function* readMailArchive(
  filename: string,
  format: string,
  displayName = basename(filename),
  onFolder?: (folder: string) => void,
  preserveEnumeration = false,
  options: ArchiveReadOptions = {},
): AsyncGenerator<ArchiveItem> {
  if (format === 'pst' || format === 'ost') {
    // The converter classifies skipped positions without converting them.
    yield* pffMessages(filename, onFolder, preserveEnumeration, options);
    return;
  }
  if (format === 'zip') {
    yield* skipped(zipMessages(filename, onFolder), options.skip ?? 0, options.onHeartbeat);
    return;
  }
  const stream = createReadStream(filename);
  try {
    yield* skipped(
      textMessages(stream, format, basename(displayName).replace(/\.[^.]+$/, '') || 'Importados'),
      options.skip ?? 0,
      options.onHeartbeat,
    );
  } finally {
    stream.destroy();
  }
}
