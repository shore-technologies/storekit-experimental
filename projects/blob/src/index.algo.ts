import { assert, Bytes, op } from "@algorandfoundation/algorand-typescript";
import type { bytes, uint64 } from "@algorandfoundation/algorand-typescript";

/**
 * BlobStorage: one byte string larger than a box, in the boxes of the
 * calling app.
 *
 * A blob is cut into chunks of one size, and every chunk but the last is
 * full, so the chunk of a byte is `offset / chunkSize`. The size is chosen
 * at create time: chunks of 32,768 bytes cost the least deposit, and chunks
 * of 2,048 bytes or less take one box reference each, which suits a blob
 * that contracts read.
 *
 * ```ts
 * import { create, append, read } from "blob";
 *
 * create("logo", 2048);
 * append("logo", part);
 * const head = read("logo", 0, 64);
 * ```
 *
 * The blob `name` is two kinds of box, named in ARC-87 notation behind one
 * prefix:
 *
 * - `b_<name>.meta`: the header
 * - `b_<name>[<n>]`: chunk `n`, the bytes `n * chunkSize` on
 */

/** The prefix of every box of a blob. */
const PREFIX = "b_";

/** The first byte of the header: the layout version. */
const VERSION: uint64 = 1;
/** The first byte of the header of a blob that `drop` is deleting. */
const DROPPING: uint64 = 0;
const HEADER_SIZE: uint64 = 13;
const OFF_LENGTH: uint64 = 5;
/** The largest chunk: the largest box. */
const MAX_CHUNK_SIZE: uint64 = 32768;

type Header = {
  chunkSize: uint64;
  length: uint64;
};

function decimal(value: uint64): bytes {
  const digit = op.extract(Bytes("0123456789"), value % 10, 1);
  if (value < 10) return digit;
  return decimal(value / 10).concat(digit);
}

/** `b_<name>.meta` */
export function metaName(name: string): bytes {
  return Bytes(PREFIX).concat(Bytes(name)).concat(Bytes(".meta"));
}

/** `b_<name>[<n>]` */
export function chunkName(name: string, n: uint64): bytes {
  return Bytes(PREFIX)
    .concat(Bytes(name))
    .concat(Bytes("["))
    .concat(decimal(n))
    .concat(Bytes("]"));
}

function header(name: string): Header {
  const box = metaName(name);
  const [, found] = op.Box.length(box);
  assert(found, "ERR:NEXIST");
  const fixed = op.Box.extract(box, 0, HEADER_SIZE);
  assert(op.getByte(fixed, 0) === VERSION, "ERR:NEXIST");
  return {
    chunkSize: op.extractUint32(fixed, 1),
    length: op.extractUint64(fixed, OFF_LENGTH),
  };
}

function writeLength(name: string, end: uint64): void {
  op.Box.replace(metaName(name), OFF_LENGTH, op.itob(end));
}

/**
 * Creates the empty blob `name`.
 *
 * @param size the bytes of a full chunk, 1 to 32,768
 */
export function create(name: string, size: uint64): void {
  const box = metaName(name);
  const [, found] = op.Box.length(box);
  assert(!found, "ERR:EXISTS");
  assert(size > 0 && size <= MAX_CHUNK_SIZE, "ERR:CHUNK");
  op.Box.put(
    box,
    op
      .extract(op.itob(VERSION), 7, 1)
      .concat(op.extract(op.itob(size), 4, 4))
      .concat(op.bzero(8)),
  );
}

export function exists(name: string): boolean {
  const [, found] = op.Box.length(metaName(name));
  return found;
}

/** The number of bytes of the blob. */
export function length(name: string): uint64 {
  return header(name).length;
}

/** The bytes of a full chunk of the blob. */
export function chunkSize(name: string): uint64 {
  return header(name).chunkSize;
}

/**
 * Appends bytes at the end of the blob: the last chunk fills up, then new
 * ones.
 *
 * @returns the new length
 */
export function append(name: string, data: bytes): uint64 {
  const h = header(name);
  let end: uint64 = h.length;
  let at: uint64 = 0;
  while (at < data.length) {
    const box = chunkName(name, end / h.chunkSize);
    const used: uint64 = end % h.chunkSize;
    let take: uint64 = h.chunkSize - used;
    if (take > data.length - at) take = data.length - at;
    const part = op.substring(data, at, at + take);
    if (used === 0) {
      op.Box.put(box, part);
    } else {
      op.Box.resize(box, used + take);
      op.Box.replace(box, used, part);
    }
    end += take;
    at += take;
  }
  if (end !== h.length) writeLength(name, end);
  return end;
}

/**
 * Overwrites bytes of the blob from `offset` on. The bytes must be within
 * the length of the blob: `append` makes it longer.
 */
export function write(name: string, offset: uint64, data: bytes): void {
  const h = header(name);
  assert(offset + data.length <= h.length, "ERR:OOB");
  let to: uint64 = offset;
  let at: uint64 = 0;
  while (at < data.length) {
    const start: uint64 = to % h.chunkSize;
    let take: uint64 = h.chunkSize - start;
    if (take > data.length - at) take = data.length - at;
    op.Box.replace(
      chunkName(name, to / h.chunkSize),
      start,
      op.substring(data, at, at + take),
    );
    to += take;
    at += take;
  }
}

/**
 * The `size` bytes of the blob from `offset` on. They are one AVM value, so
 * `size` is at most 4,096.
 */
export function read(name: string, offset: uint64, size: uint64): bytes {
  const h = header(name);
  assert(offset + size <= h.length, "ERR:OOB");
  let out = Bytes();
  let from: uint64 = offset;
  let left: uint64 = size;
  while (left > 0) {
    const start: uint64 = from % h.chunkSize;
    let take: uint64 = h.chunkSize - start;
    if (take > left) take = left;
    out = out.concat(
      op.Box.extract(chunkName(name, from / h.chunkSize), start, take),
    );
    from += take;
    left -= take;
  }
  return out;
}

/**
 * Shortens the blob to `size` bytes in steps: a call takes `maxBoxes`
 * chunks at most, from the end, and writes the length that it has reached.
 *
 * @returns the length now; call again until it is `size`
 */
export function truncate(name: string, size: uint64, maxBoxes: uint64): uint64 {
  const h = header(name);
  assert(size <= h.length, "ERR:OOB");
  let end: uint64 = h.length;
  let left: uint64 = maxBoxes;
  while (end > size && left > 0) {
    const n: uint64 = (end - 1) / h.chunkSize;
    const base: uint64 = n * h.chunkSize;
    const box = chunkName(name, n);
    if (size <= base) {
      op.Box.delete(box);
      end = base;
    } else {
      op.Box.resize(box, size - base);
      end = size;
    }
    left -= 1;
  }
  if (end !== h.length) writeLength(name, end);
  return end;
}

/**
 * Deletes the blob in steps: a call deletes `maxBoxes` boxes at most, the
 * chunks from the end and then the header. The first call ends the blob, so
 * every other function fails on it from then on, and the name is free again
 * when the last box is gone.
 *
 * @returns 0 when the blob is gone; otherwise call again
 */
export function drop(name: string, maxBoxes: uint64): uint64 {
  const box = metaName(name);
  const [, found] = op.Box.length(box);
  assert(found, "ERR:NEXIST");
  const fixed = op.Box.extract(box, 0, HEADER_SIZE);
  if (op.getByte(fixed, 0) !== DROPPING) op.Box.replace(box, 0, op.bzero(1));
  const size: uint64 = op.extractUint32(fixed, 1);
  let end: uint64 = op.extractUint64(fixed, OFF_LENGTH);
  let left: uint64 = maxBoxes;
  while (end > 0 && left > 0) {
    const n: uint64 = (end - 1) / size;
    op.Box.delete(chunkName(name, n));
    end = n * size;
    left -= 1;
  }
  if (end === 0 && left > 0) {
    op.Box.delete(box);
    return 0;
  }
  writeLength(name, end);
  return (end + size - 1) / size + 1;
}
