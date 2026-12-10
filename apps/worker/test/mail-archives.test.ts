import { it, expect } from 'vitest';
import { Readable } from 'node:stream';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ZipFile } from 'yazl';
import {
  mboxMessages,
  readMailArchive,
  type ArchiveMessage,
} from '../src/archives/read-mail-archive.js';
import { toMbox } from '../../api/src/modules/mail-archive-exports.js';
it('roundtrips mboxrd quoting, non-UTF8 bytes and multiple messages across chunk boundaries', async () => {
  const raw = Buffer.from(
    'From: a@example.com\r\nSubject: Test\r\n\r\nFrom body\r\n>From quoted\r\n\xe9\r\n',
    'latin1',
  );
  const encoded = toMbox(raw, new Date('2026-10-07T12:00:00Z'), 'a@example.com');
  const result = [];
  for await (const value of mboxMessages(
    Readable.from([encoded.subarray(0, 6), encoded.subarray(6), encoded]),
  ))
    result.push(value);
  expect(result).toHaveLength(2);
  expect((result[0] as ArchiveMessage).raw.toString('latin1')).toContain(
    'From body\n>From quoted\n\xe9',
  );
});
it('reads EMLX declared MIME and ZIP folders, ignoring non-mail files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apmail-archive-'));
  try {
    const mime = Buffer.from(
      'From: a@example.com\r\nTo: b@example.com\r\nSubject: Example\r\n\r\nBody',
    );
    const emlx = join(dir, 'apple.emlx');
    await writeFile(
      emlx,
      Buffer.concat([Buffer.from(mime.length + '\n'), mime, Buffer.from('\n<plist/>')]),
    );
    const items = [];
    for await (const item of readMailArchive(emlx, 'emlx')) items.push(item);
    expect((items[0] as ArchiveMessage).raw.equals(mime)).toBe(true);
    const zip = new ZipFile();
    zip.addEmptyDirectory('Empty');
    zip.addBuffer(mime, 'Inbox/message.eml');
    zip.addBuffer(Buffer.from('ignored'), 'notes.txt');
    zip.end();
    const chunks: Buffer[] = [];
    for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
    const name = join(dir, 'mail.zip');
    await writeFile(name, Buffer.concat(chunks));
    const messages = [];
    const folders: string[] = [];
    for await (const item of readMailArchive(name, 'zip', 'mail.zip', (path) => folders.push(path)))
      messages.push(item);
    expect(messages).toEqual([{ folder: 'Inbox', raw: mime }]);
    expect(folders).toEqual(['Empty', 'Inbox']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
const small = (id: string) =>
  Buffer.from(`From: a@example.com\r\nMessage-ID: <${id}@qa>\r\nSubject: ${id}\r\n\r\nBody\r\n`);
// 52 MiB in short lines: over the 50 MiB per-message limit without one huge line.
const oversized = () =>
  Buffer.concat([small('big'), Buffer.from(('x'.repeat(1023) + '\n').repeat(52 * 1024))]);
it('reports an oversized MBOX message and keeps the following ones in position', async () => {
  const mbox = Buffer.concat([
    toMbox(small('one'), new Date(), 'a@example.com'),
    Buffer.from('From a@example.com Thu Jan  1 00:00:00 2026\n'),
    oversized(),
    Buffer.from('\n'),
    toMbox(small('three'), new Date(), 'a@example.com'),
  ]);
  const items = [];
  for await (const item of mboxMessages(Readable.from([mbox]))) items.push(item);
  expect(items).toHaveLength(3);
  expect((items[0] as ArchiveMessage).raw.toString()).toContain('Subject: one');
  expect(items[1]).toMatchObject({ error: { reason: 'message_too_large' } });
  expect((items[2] as ArchiveMessage).raw.toString()).toContain('Subject: three');
}, 60000);
it('isolates an oversized ZIP entry instead of aborting the archive', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apmail-archive-'));
  try {
    const zip = new ZipFile();
    zip.addBuffer(small('first'), 'Inbox/1.eml');
    zip.addBuffer(oversized(), 'Inbox/2.eml');
    zip.addBuffer(small('last'), 'Inbox/3.eml');
    zip.end();
    const chunks: Buffer[] = [];
    for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
    const name = join(dir, 'mail.zip');
    await writeFile(name, Buffer.concat(chunks));
    const items = [];
    for await (const item of readMailArchive(name, 'zip', 'mail.zip')) items.push(item);
    expect(items).toHaveLength(3);
    expect(items[1]).toMatchObject({ folder: 'Inbox', error: { reason: 'message_too_large' } });
    expect((items[2] as ArchiveMessage).raw.toString()).toContain('Subject: last');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);
