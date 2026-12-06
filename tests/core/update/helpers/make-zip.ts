import { crc32, deflateRawSync } from 'node:zlib';

export interface FixtureEntry {
  name: string | Buffer;
  data?: Buffer;
  method?: number;
  flags?: number;
  externalAttr?: number;
  declaredSize?: number;
  crc?: number;
  zip64?: boolean;
}

function zip64Extra(...values: number[]): Buffer {
  const extra = Buffer.alloc(4 + values.length * 8);
  extra.writeUInt16LE(1, 0);
  extra.writeUInt16LE(values.length * 8, 2);
  values.forEach((value, index) => extra.writeBigUInt64LE(BigInt(value), 4 + index * 8));
  return extra;
}

export function makeZip(entries: FixtureEntry[], options: { zip64?: boolean; comment?: Buffer } = {}): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = entry.data ?? Buffer.alloc(0);
    const size = entry.declaredSize ?? data.length;
    const crc = entry.crc ?? crc32(data);
    const method = entry.method ?? 0;
    const flags = entry.flags ?? 0x800;
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const descriptor = (flags & 8) !== 0;
    const localExtra = entry.zip64 ? zip64Extra(size, compressed.length) : Buffer.alloc(0);
    const centralExtra = entry.zip64 ? zip64Extra(size, compressed.length, offset) : Buffer.alloc(0);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(entry.zip64 ? 45 : 20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(descriptor ? 0 : crc, 14);
    local.writeUInt32LE(entry.zip64 ? 0xffffffff : descriptor ? 0 : compressed.length, 18);
    local.writeUInt32LE(entry.zip64 ? 0xffffffff : descriptor ? 0 : size, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(localExtra.length, 28);

    const directoryEntry = Buffer.alloc(46);
    directoryEntry.writeUInt32LE(0x02014b50, 0);
    directoryEntry.writeUInt16LE(0x032d, 4);
    directoryEntry.writeUInt16LE(entry.zip64 ? 45 : 20, 6);
    directoryEntry.writeUInt16LE(flags, 8);
    directoryEntry.writeUInt16LE(method, 10);
    directoryEntry.writeUInt32LE(crc, 16);
    directoryEntry.writeUInt32LE(entry.zip64 ? 0xffffffff : compressed.length, 20);
    directoryEntry.writeUInt32LE(entry.zip64 ? 0xffffffff : size, 24);
    directoryEntry.writeUInt16LE(name.length, 28);
    directoryEntry.writeUInt16LE(centralExtra.length, 30);
    directoryEntry.writeUInt32LE(entry.externalAttr ?? 0, 38);
    directoryEntry.writeUInt32LE(entry.zip64 ? 0xffffffff : offset, 42);

    const localRecord = Buffer.concat([local, name, localExtra, compressed]);
    locals.push(localRecord);
    central.push(directoryEntry, name, centralExtra);
    offset += localRecord.length;
    if (descriptor) {
      const footer = Buffer.alloc(entry.zip64 ? 24 : 16);
      footer.writeUInt32LE(0x08074b50, 0);
      footer.writeUInt32LE(crc, 4);
      if (entry.zip64) {
        footer.writeBigUInt64LE(BigInt(compressed.length), 8);
        footer.writeBigUInt64LE(BigInt(size), 16);
      } else {
        footer.writeUInt32LE(compressed.length, 8);
        footer.writeUInt32LE(size, 12);
      }
      locals.push(footer);
      offset += footer.length;
    }
  }

  const directory = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options.zip64 ? 0xffff : entries.length, 8);
  eocd.writeUInt16LE(options.zip64 ? 0xffff : entries.length, 10);
  eocd.writeUInt32LE(options.zip64 ? 0xffffffff : directory.length, 12);
  eocd.writeUInt32LE(options.zip64 ? 0xffffffff : offset, 16);
  const comment = options.comment ?? Buffer.alloc(0);
  eocd.writeUInt16LE(comment.length, 20);

  const records: Buffer[] = [];
  if (options.zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeBigUInt64LE(BigInt(entries.length), 24);
    record.writeBigUInt64LE(BigInt(entries.length), 32);
    record.writeBigUInt64LE(BigInt(directory.length), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);

    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset + directory.length), 8);
    locator.writeUInt32LE(1, 16);
    records.push(record, locator);
  }
  return Buffer.concat([...locals, directory, ...records, eocd, comment]);
}
