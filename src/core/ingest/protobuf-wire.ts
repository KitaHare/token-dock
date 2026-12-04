interface WireSelection {
  varints?: readonly number[];
  bytes?: readonly number[];
  /** 重复出现的长度型字段，按出现顺序全部保留（bytes 里同号字段只留最后一个）。 */
  repeatedBytes?: readonly number[];
}

interface WireFields {
  varints: ReadonlyMap<number, number>;
  bytes: ReadonlyMap<number, Uint8Array>;
  repeatedBytes: ReadonlyMap<number, readonly Uint8Array[]>;
}

/** Select fields by number from one message. Length-delimited values stay as bytes. */
export function readWireFields(data: Uint8Array, selection: WireSelection): WireFields {
  const varints = new Map<number, number>();
  const bytes = new Map<number, Uint8Array>();
  const repeatedBytes = new Map<number, Uint8Array[]>();
  const groups: number[] = [];
  let offset = 0;

  function skipVarint(): void {
    for (let i = 0; i < 10; i++) {
      const byte = data[offset++];
      if (byte === undefined || (i === 9 && byte > 1)) break;
      if (byte < 128) return;
    }
    throw new RangeError('Invalid protobuf varint');
  }

  function readUint(): number {
    const start = offset;
    skipVarint();
    let value = 0;
    for (let i = offset - 1; i >= start; i--) {
      value = value * 128 + (data[i]! & 0x7f);
    }
    if (!Number.isSafeInteger(value)) throw new RangeError('Protobuf integer out of range');
    return value;
  }

  function skipBytes(length: number): void {
    if (length > data.length - offset) throw new RangeError('Truncated protobuf field');
    offset += length;
  }

  while (offset < data.length) {
    const tag = readUint();
    if (tag < 8 || tag > 0xffffffff) throw new RangeError('Invalid protobuf tag');
    const field = tag >>> 3;
    switch (tag & 7) {
      case 0:
        if (groups.length === 0 && selection.varints?.includes(field)) varints.set(field, readUint());
        else skipVarint();
        break;
      case 1:
        skipBytes(8);
        break;
      case 2: {
        const length = readUint();
        const start = offset;
        skipBytes(length);
        if (groups.length === 0 && selection.bytes?.includes(field)) bytes.set(field, data.subarray(start, offset));
        if (groups.length === 0 && selection.repeatedBytes?.includes(field)) {
          const list = repeatedBytes.get(field);
          if (list) list.push(data.subarray(start, offset));
          else repeatedBytes.set(field, [data.subarray(start, offset)]);
        }
        break;
      }
      case 3:
        groups.push(field);
        break;
      case 4:
        if (groups.pop() !== field) throw new RangeError('Mismatched protobuf group');
        break;
      case 5:
        skipBytes(4);
        break;
      default:
        throw new RangeError('Invalid protobuf wire type');
    }
  }
  if (groups.length > 0) throw new RangeError('Unclosed protobuf group');
  return { varints, bytes, repeatedBytes };
}
