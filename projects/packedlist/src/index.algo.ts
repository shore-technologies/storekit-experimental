import { assert, Bytes, op } from "@algorandfoundation/algorand-typescript";
import type { bytes, uint64 } from "@algorandfoundation/algorand-typescript";

/**
 * PackedList: fixed-size records packed in the boxes of the calling app.
 *
 * A data box holds raw records and nothing else, and every data box but the
 * last is full, so the box and the offset of a record follow from its index
 * by arithmetic. The list reads no record: order, if it matters, is an
 * index that the caller keeps inside the record.
 *
 * A remove flags the slot and moves nothing. The space comes back only when
 * the caller asks: `insert` writes into deleted slots that it names, `trim`
 * drops the deleted slots at the end, and `compact` fills named deleted
 * slots with the last records.
 *
 * ```ts
 * import { create, append, get } from "packed-list";
 *
 * create("scores", 2048, 8, "uint64");
 * const high = append("scores", op.itob(7).concat(op.itob(9)));
 * const first = get("scores", high - 2);
 * ```
 *
 * The list `name` is three kinds of box, named in ARC-87 notation behind
 * one prefix:
 *
 * - `p_<name>.meta`: the header and the schema string
 * - `p_<name>[<n>]`: data box `n`, the records of the slots `n * valuesPerBox` on
 * - `p_<name>.free[<m>]`: one bit for each of the slots `m * 16384` on, set
 *   when the slot is deleted; the box exists only while one of them is
 */

/** The prefix of every box of a PackedList. */
const PREFIX = "p_";

/** The first byte of the header: the layout version. */
const VERSION: uint64 = 1;
/** The first byte of the header of a list that `drop` is deleting. */
const DROPPING: uint64 = 0;
/** The bytes of the header before the schema string. */
const HEADER_SIZE: uint64 = 21;
const OFF_HIGH: uint64 = 5;

/** The largest box. */
const MAX_BOX_SIZE: uint64 = 32768;
/** The largest record: one AVM value. */
const MAX_VALUE_SIZE: uint64 = 4096;
/** The slots of one bitmap box: 2,048 bytes of 8 bits. */
const PER_BITMAP: uint64 = 16384;
/** More data boxes than a list has: no limit for a trim. */
const ALL: uint64 = 2 ** 32;

/** What `meta` returns: the header of a list. */
export type PackedListMeta = {
  /** Bytes of a record. */
  valueSize: uint64;
  /** Records of a full data box. */
  valuesPerBox: uint64;
  /** Slots in use, the deleted ones included: indexes run from 0 to `high - 1`. */
  high: uint64;
  /** Deleted slots below `high`. */
  holes: uint64;
  /** What a record is, for readers; the list does not use it. */
  valueSchema: string;
};

type Header = {
  valueSize: uint64;
  valuesPerBox: uint64;
  high: uint64;
  holes: uint64;
};

function decimal(value: uint64): bytes {
  const digit = op.extract(Bytes("0123456789"), value % 10, 1);
  if (value < 10) return digit;
  return decimal(value / 10).concat(digit);
}

/** `p_<name>.meta` */
export function metaName(name: string): bytes {
  return Bytes(PREFIX).concat(Bytes(name)).concat(Bytes(".meta"));
}

/** `p_<name>[<n>]` */
export function dataName(name: string, n: uint64): bytes {
  return Bytes(PREFIX)
    .concat(Bytes(name))
    .concat(Bytes("["))
    .concat(decimal(n))
    .concat(Bytes("]"));
}

/** `p_<name>.free[<m>]` */
export function freeName(name: string, m: uint64): bytes {
  return Bytes(PREFIX)
    .concat(Bytes(name))
    .concat(Bytes(".free["))
    .concat(decimal(m))
    .concat(Bytes("]"));
}

function header(name: string): Header {
  const box = metaName(name);
  const [, found] = op.Box.length(box);
  assert(found, "ERR:NEXIST");
  const fixed = op.Box.extract(box, 0, HEADER_SIZE);
  assert(op.getByte(fixed, 0) === VERSION, "ERR:NEXIST");
  return {
    valueSize: op.extractUint16(fixed, 1),
    valuesPerBox: op.extractUint16(fixed, 3),
    high: op.extractUint64(fixed, 5),
    holes: op.extractUint64(fixed, 13),
  };
}

function writeCounts(name: string, high: uint64, holes: uint64): void {
  op.Box.replace(
    metaName(name),
    OFF_HIGH,
    op.itob(high).concat(op.itob(holes)),
  );
}

/** Whether the bit of a slot is set in its bitmap box. */
function isDeleted(name: string, index: uint64): boolean {
  const box = freeName(name, index / PER_BITMAP);
  const bit: uint64 = index % PER_BITMAP;
  const [length, found] = op.Box.length(box);
  if (!found || bit / 8 >= length) return false;
  return op.getBit(op.Box.extract(box, bit / 8, 1), bit % 8);
}

/** Sets the bit of a slot; its bitmap box is created or grows to it. */
function mark(name: string, index: uint64): void {
  const box = freeName(name, index / PER_BITMAP);
  const bit: uint64 = index % PER_BITMAP;
  const at: uint64 = bit / 8;
  const [length, found] = op.Box.length(box);
  if (!found) op.Box.create(box, at + 1);
  else if (at >= length) op.Box.resize(box, at + 1);
  op.Box.replace(box, at, op.setBit(op.Box.extract(box, at, 1), bit % 8, 1));
}

/**
 * Cuts a bitmap box down to its last byte with a set bit, and deletes it
 * when no bit is set: a list without deleted slots has no bitmap box.
 */
function tidy(box: bytes): void {
  const [length, found] = op.Box.length(box);
  if (!found) return;
  let end: uint64 = length;
  while (end >= 64 && op.Box.extract(box, end - 64, 64) === op.bzero(64)) {
    end -= 64;
  }
  while (end >= 8 && op.btoi(op.Box.extract(box, end - 8, 8)) === 0) end -= 8;
  while (end > 0 && op.btoi(op.Box.extract(box, end - 1, 1)) === 0) end -= 1;
  if (end === 0) op.Box.delete(box);
  else if (end < length) op.Box.resize(box, end);
}

/** Clears the bit of a deleted slot. */
function unmark(name: string, index: uint64): void {
  const box = freeName(name, index / PER_BITMAP);
  const bit: uint64 = index % PER_BITMAP;
  const at: uint64 = bit / 8;
  op.Box.replace(box, at, op.setBit(op.Box.extract(box, at, 1), bit % 8, 0));
  tidy(box);
}

/**
 * The deleted slots in a row that end just before slot `end`, `max` at the
 * most. Whole bytes and runs of 64 bytes of set bits are passed at once.
 */
function deletedBefore(name: string, end: uint64, max: uint64): uint64 {
  let n: uint64 = 0;
  while (n < max) {
    const index: uint64 = end - 1 - n;
    const box = freeName(name, index / PER_BITMAP);
    const bit: uint64 = index % PER_BITMAP;
    const at: uint64 = bit / 8;
    const [length, found] = op.Box.length(box);
    if (!found || at >= length) break;
    if (bit % 8 === 7) {
      if (
        at >= 63 &&
        n + 512 <= max &&
        op.Box.extract(box, at - 63, 64) === op.bzero(64).bitwiseInvert()
      ) {
        n += 512;
        continue;
      }
      if (n + 8 <= max && op.btoi(op.Box.extract(box, at, 1)) === 255) {
        n += 8;
        continue;
      }
    }
    if (!op.getBit(op.Box.extract(box, at, 1), bit % 8)) break;
    n += 1;
  }
  return n;
}

/**
 * Takes the bits of the slots `high` to `old - 1` out of the bitmap boxes,
 * after a trim has lowered the end of the list from `old` to `high`.
 */
function clearFrom(name: string, high: uint64, old: uint64): void {
  const first: uint64 = high / PER_BITMAP;
  const keep: uint64 = high % PER_BITMAP;
  let m: uint64 = (old - 1) / PER_BITMAP;
  while (m > first) {
    op.Box.delete(freeName(name, m));
    m -= 1;
  }
  const box = freeName(name, first);
  const [length, found] = op.Box.length(box);
  if (!found) return;
  if (keep === 0) {
    op.Box.delete(box);
    return;
  }
  const size: uint64 = (keep + 7) / 8;
  if (length > size) op.Box.resize(box, size);
  if (keep % 8 !== 0 && length >= size) {
    // The last byte keeps its first `keep % 8` bits.
    const last: uint64 = op.btoi(op.Box.extract(box, size - 1, 1));
    const cut: uint64 = 255 >> (keep % 8);
    op.Box.replace(
      box,
      size - 1,
      op.extract(op.itob(last & (255 - cut)), 7, 1),
    );
  }
  tidy(box);
}

/**
 * Drops the deleted slots at the end of the list, in `maxBoxes` data boxes
 * at most: the data boxes shrink or go, and so do the bits of the slots.
 *
 * @returns the new `high` and `holes`
 */
function trimEnd(
  name: string,
  h: Header,
  from: uint64,
  deleted: uint64,
  maxBoxes: uint64,
): [uint64, uint64] {
  let high: uint64 = from;
  let holes: uint64 = deleted;
  let left: uint64 = maxBoxes;
  while (high > 0 && holes > 0 && left > 0) {
    const n: uint64 = (high - 1) / h.valuesPerBox;
    const inBox: uint64 = high - n * h.valuesPerBox;
    const run = deletedBefore(name, high, inBox);
    if (run === 0) break;
    const box = dataName(name, n);
    if (run === inBox) op.Box.delete(box);
    else op.Box.resize(box, (inBox - run) * h.valueSize);
    clearFrom(name, high - run, high);
    high -= run;
    holes -= run;
    left -= 1;
    // A live record ends the run.
    if (run < inBox) break;
  }
  return [high, holes];
}

/**
 * Creates the empty list `name`.
 *
 * @param maxBoxSize the size of a full data box, up to 32,768 bytes; a box
 *   of 2,048 bytes or less takes one box reference
 * @param valueSize the bytes of a record, 1 to 4,096
 * @param valueSchema what a record is, for readers; the list does not use it
 */
export function create(
  name: string,
  maxBoxSize: uint64,
  valueSize: uint64,
  valueSchema: string,
): void {
  const box = metaName(name);
  const [, found] = op.Box.length(box);
  assert(!found, "ERR:EXISTS");
  assert(
    valueSize > 0 &&
      valueSize <= MAX_VALUE_SIZE &&
      valueSize <= maxBoxSize &&
      maxBoxSize <= MAX_BOX_SIZE,
    "ERR:SIZE",
  );
  op.Box.put(
    box,
    op
      .extract(op.itob(VERSION), 7, 1)
      .concat(op.extract(op.itob(valueSize), 6, 2))
      .concat(op.extract(op.itob(maxBoxSize / valueSize), 6, 2))
      .concat(op.bzero(16))
      .concat(Bytes(valueSchema)),
  );
}

export function exists(name: string): boolean {
  const [, found] = op.Box.length(metaName(name));
  return found;
}

/** The header of the list. */
export function meta(name: string): PackedListMeta {
  const h = header(name);
  const box = metaName(name);
  const [length] = op.Box.length(box);
  return {
    valueSize: h.valueSize,
    valuesPerBox: h.valuesPerBox,
    high: h.high,
    holes: h.holes,
    valueSchema: op.Box.extract(
      box,
      HEADER_SIZE,
      length - HEADER_SIZE,
    ).toString(),
  };
}

/** The number of live records: `high - holes`. */
export function count(name: string): uint64 {
  const h = header(name);
  return h.high - h.holes;
}

/**
 * Appends whole records at the end of the list: the last data box fills up,
 * then new ones. An append never takes a deleted slot.
 *
 * @returns the new `high`; the index of the first new record is the old one
 */
export function append(name: string, data: bytes): uint64 {
  const h = header(name);
  assert(data.length % h.valueSize === 0, "ERR:DATALEN");
  const full: uint64 = h.valuesPerBox * h.valueSize;
  let high: uint64 = h.high;
  let at: uint64 = 0;
  while (at < data.length) {
    const box = dataName(name, high / h.valuesPerBox);
    const used: uint64 = (high % h.valuesPerBox) * h.valueSize;
    let take: uint64 = full - used;
    if (take > data.length - at) take = data.length - at;
    const part = op.substring(data, at, at + take);
    if (used === 0) {
      op.Box.put(box, part);
    } else {
      op.Box.resize(box, used + take);
      op.Box.replace(box, used, part);
    }
    high += take / h.valueSize;
    at += take;
  }
  if (high !== h.high) op.Box.replace(metaName(name), OFF_HIGH, op.itob(high));
  return high;
}

/**
 * Writes records into deleted slots that the caller names, and clears their
 * flags. No box grows.
 *
 * @param slots the indexes of the slots, 8 bytes each
 * @param data the records, one for each slot
 */
export function insert(name: string, slots: bytes, data: bytes): void {
  const h = header(name);
  assert(
    slots.length % 8 === 0 && data.length === (slots.length / 8) * h.valueSize,
    "ERR:DATALEN",
  );
  let i: uint64 = 0;
  while (i < slots.length) {
    const index: uint64 = op.extractUint64(slots, i);
    assert(index < h.high, "ERR:OOB");
    assert(isDeleted(name, index), "ERR:INUSE");
    unmark(name, index);
    op.Box.replace(
      dataName(name, index / h.valuesPerBox),
      (index % h.valuesPerBox) * h.valueSize,
      op.extract(data, (i / 8) * h.valueSize, h.valueSize),
    );
    i += 8;
  }
  writeCounts(name, h.high, h.holes - slots.length / 8);
}

/** The data box of a slot and the offset of its record in the box. */
export function locate(name: string, index: uint64): [uint64, uint64] {
  const h = header(name);
  assert(index < h.high, "ERR:OOB");
  return [index / h.valuesPerBox, (index % h.valuesPerBox) * h.valueSize];
}

/** The record of a live slot. */
export function get(name: string, index: uint64): bytes {
  const h = header(name);
  assert(index < h.high, "ERR:OOB");
  // A list without deleted slots has no bitmap box to look at.
  if (h.holes > 0) assert(!isDeleted(name, index), "ERR:DLTD");
  return op.Box.extract(
    dataName(name, index / h.valuesPerBox),
    (index % h.valuesPerBox) * h.valueSize,
    h.valueSize,
  );
}

/** Overwrites the record of a live slot. */
export function set(name: string, index: uint64, value: bytes): void {
  const h = header(name);
  assert(value.length === h.valueSize, "ERR:DATALEN");
  assert(index < h.high, "ERR:OOB");
  if (h.holes > 0) assert(!isDeleted(name, index), "ERR:DLTD");
  op.Box.replace(
    dataName(name, index / h.valuesPerBox),
    (index % h.valuesPerBox) * h.valueSize,
    value,
  );
}

/** Whether a slot holds a record: it is below `high` and not deleted. */
export function isLive(name: string, index: uint64): boolean {
  const h = header(name);
  if (index >= h.high) return false;
  return h.holes === 0 || !isDeleted(name, index);
}

/**
 * Deletes the record of a slot: the slot is flagged, no record moves, no
 * data box changes and every other index stays as it is.
 *
 * @returns the number of live records
 */
export function remove(name: string, index: uint64): uint64 {
  const h = header(name);
  assert(index < h.high, "ERR:OOB");
  assert(!isDeleted(name, index), "ERR:DLTD");
  mark(name, index);
  writeCounts(name, h.high, h.holes + 1);
  return h.high - h.holes - 1;
}

/**
 * Drops the deleted slots at the end of the list, in `maxBoxes` data boxes
 * at most. No live record moves.
 *
 * @returns the new `high`
 */
export function trim(name: string, maxBoxes: uint64): uint64 {
  const h = header(name);
  const [high, holes] = trimEnd(name, h, h.high, h.holes, maxBoxes);
  if (high !== h.high) writeCounts(name, high, holes);
  return high;
}

/**
 * Fills deleted slots that the caller names with records from the end of
 * the list, and drops the deleted slots that are at the end. This is the
 * only call that changes the index of a live record. A named slot that a
 * trim has dropped already is passed over.
 *
 * @param slots the indexes of deleted slots, 8 bytes each
 * @returns the moves, 16 bytes each: the index that a record had and the
 *   index that it has now
 */
export function compact(name: string, slots: bytes): bytes {
  const h = header(name);
  assert(slots.length % 8 === 0, "ERR:DATALEN");
  const ended = trimEnd(name, h, h.high, h.holes, ALL);
  let high: uint64 = ended[0];
  let holes: uint64 = ended[1];
  let moves = Bytes();
  let i: uint64 = 0;
  while (i < slots.length) {
    const index: uint64 = op.extractUint64(slots, i);
    i += 8;
    if (index >= high) continue;
    assert(isDeleted(name, index), "ERR:INUSE");
    // The last slot is live: the trim has dropped the deleted ones.
    const last: uint64 = high - 1;
    const from = dataName(name, last / h.valuesPerBox);
    const offset: uint64 = (last % h.valuesPerBox) * h.valueSize;
    op.Box.replace(
      dataName(name, index / h.valuesPerBox),
      (index % h.valuesPerBox) * h.valueSize,
      op.Box.extract(from, offset, h.valueSize),
    );
    unmark(name, index);
    if (offset === 0) op.Box.delete(from);
    else op.Box.resize(from, offset);
    moves = moves.concat(op.itob(last)).concat(op.itob(index));
    const next = trimEnd(name, h, last, holes - 1, ALL);
    high = next[0];
    holes = next[1];
  }
  if (high !== h.high) writeCounts(name, high, holes);
  return moves;
}

/**
 * Deletes the list in steps: a call deletes `maxBoxes` boxes at most, the
 * bitmap boxes first, then the data boxes from the end, then the header.
 * The first call ends the list, so every other function fails on it from
 * then on, and the name is free again when the last box is gone.
 *
 * @returns 0 when the list is gone; otherwise call again
 */
export function drop(name: string, maxBoxes: uint64): uint64 {
  const box = metaName(name);
  const [, found] = op.Box.length(box);
  assert(found, "ERR:NEXIST");
  const fixed = op.Box.extract(box, 0, HEADER_SIZE);
  const valuesPerBox: uint64 = op.extractUint16(fixed, 3);
  let high: uint64 = op.extractUint64(fixed, 5);
  // While a list is dropped, the count of deleted slots is the count of
  // bitmap boxes that may be left.
  let bitmaps: uint64 = op.extractUint64(fixed, 13);
  if (op.getByte(fixed, 0) !== DROPPING) {
    op.Box.replace(box, 0, op.bzero(1));
    bitmaps = bitmaps > 0 ? (high + PER_BITMAP - 1) / PER_BITMAP : 0;
  }
  let left: uint64 = maxBoxes;
  while (bitmaps > 0 && left > 0) {
    bitmaps -= 1;
    op.Box.delete(freeName(name, bitmaps));
    left -= 1;
  }
  while (high > 0 && left > 0) {
    const n: uint64 = (high - 1) / valuesPerBox;
    op.Box.delete(dataName(name, n));
    high = n * valuesPerBox;
    left -= 1;
  }
  if (bitmaps === 0 && high === 0 && left > 0) {
    op.Box.delete(box);
    return 0;
  }
  writeCounts(name, high, bitmaps);
  return bitmaps + (high + valuesPerBox - 1) / valuesPerBox + 1;
}
