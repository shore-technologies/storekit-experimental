import {
  assert,
  BigUint,
  Bytes,
  op,
} from "@algorandfoundation/algorand-typescript";
import type {
  biguint,
  bytes,
  uint64,
} from "@algorandfoundation/algorand-typescript";
import {
  DROPPING,
  FIXED_LAYOUT,
  HEADER_SIZE,
  OFF_PAGE_COUNT,
  OFF_SLOT_HIGH,
  createHeader,
  metaName,
  orderName,
  orderInsert,
  orderRemove,
  readHeader,
  slotsName,
  u16,
  u32,
} from "./order.algo";
import type { Header } from "./order.algo";

const MAX_RECORD: uint64 = 2047;
const MAX_RUN: uint64 = 2048;
const BIT_MASKS = Bytes.fromHex("8040201008040201");
const PREFIX_MASKS = Bytes.fromHex("0080c0e0f0f8fcfeff");
const ONES_16 = Bytes.fromHex(
  "00010001000100010001000100010001000100010001000100010001000100010001000100010001000100010001000100010001000100010001000100010001",
);
const OFFSETS_16 = Bytes.fromHex(
  "0000000100020003000400050006000700080009000a000b000c000d000e000f0010001100120013001400150016001700180019001a001b001c001d001e001f",
);
const ONES_32 = Bytes.fromHex(
  "00000001000000010000000100000001000000010000000100000001000000010000000100000001000000010000000100000001000000010000000100000001",
);
const OFFSETS_32 = Bytes.fromHex(
  "000000000000000100000002000000030000000400000005000000060000000700000008000000090000000a0000000b0000000c0000000d0000000e0000000f",
);

function byte(value: uint64): bytes {
  return op.extract(op.itob(value), 7, 1);
}

function uint(value: uint64, width: uint64): bytes {
  return op.extract(op.itob(value), 8 - width, width);
}

function idsFrom(start: uint64, count: uint64, width: uint64): bytes {
  let out = Bytes();
  let at: uint64 = 0;
  const lanes: uint64 = width === 2 ? 32 : 16;
  const ones = width === 2 ? ONES_16 : ONES_32;
  const offsets = width === 2 ? OFFSETS_16 : OFFSETS_32;
  while (at < count) {
    let take: uint64 = count - at;
    if (take > lanes) take = lanes;
    const size: uint64 = take * width;
    const repeated: biguint =
      BigUint(op.itob(start + at)) * BigUint(op.extract(ones, 64 - size, size));
    const steps: biguint = BigUint(op.extract(offsets, 0, size));
    out = out.concat(op.bzero(size).bitwiseOr(Bytes(repeated + steps)));
    at += take;
  }
  return out;
}

function hasBit(app: uint64, box: bytes, index: uint64): boolean {
  const value: uint64 = op.getByte(
    op.AppBox.extract(app, box, index / 8, 1),
    0,
  );
  return (value & op.getByte(BIT_MASKS, index % 8)) !== 0;
}

function setBit(app: uint64, box: bytes, index: uint64, live: boolean): void {
  const at: uint64 = index / 8;
  const value: uint64 = op.getByte(op.AppBox.extract(app, box, at, 1), 0);
  const mask: uint64 = op.getByte(BIT_MASKS, index % 8);
  op.AppBox.replace(
    app,
    box,
    at,
    byte(live ? value | mask : value & (255 - mask)),
  );
}

/** Sets the bits of a consecutive run without changing earlier free bits. */
function setRunBits(
  app: uint64,
  box: bytes,
  first: uint64,
  count: uint64,
): void {
  let at: uint64 = first;
  let left: uint64 = count;
  while (left > 0) {
    const offset: uint64 = at % 8;
    let take: uint64 = 8 - offset;
    if (take > left) take = left;
    const mask: uint64 = op.getByte(PREFIX_MASKS, take) >> offset;
    const byteAt: uint64 = at / 8;
    const value: uint64 = op.getByte(op.AppBox.extract(app, box, byteAt, 1), 0);
    op.AppBox.replace(app, box, byteAt, byte(value | mask));
    at += take;
    left -= take;
  }
}

function putRecord(
  app: uint64,
  name: string,
  h: Header,
  id: uint64,
  record: bytes,
): void {
  const slotBox: uint64 = id / h.slotsPerBox;
  const index: uint64 = id % h.slotsPerBox;
  const box = slotsName(name, slotBox);
  const bitmapSize: uint64 = (h.slotsPerBox + 7) / 8;
  const [size, found] = op.AppBox.length(app, box);
  let slots: uint64 = 0;
  if (found) {
    assert(size >= bitmapSize, "ERR:SLOTS");
    assert((size - bitmapSize) % h.recordSize === 0, "ERR:SLOTS");
    slots = (size - bitmapSize) / h.recordSize;
  } else {
    op.AppBox.put(app, box, op.bzero(bitmapSize));
  }
  assert(!hasBit(app, box, index), "ERR:INUSE");
  if (index >= slots) {
    op.AppBox.resize(app, box, bitmapSize + (index + 1) * h.recordSize);
  }
  op.AppBox.replace(app, box, bitmapSize + index * h.recordSize, record);
  setBit(app, box, index, true);
}

function freeRun(
  app: uint64,
  name: string,
  h: Header,
  first: uint64,
  n: uint64,
): void {
  const slotBox: uint64 = first / h.slotsPerBox;
  const index: uint64 = first % h.slotsPerBox;
  const box = slotsName(name, slotBox);
  const bitmapSize: uint64 = (h.slotsPerBox + 7) / 8;
  const [size, found] = op.AppBox.length(app, box);
  assert(found, "ERR:DEAD");
  assert(size >= bitmapSize, "ERR:SLOTS");
  assert((size - bitmapSize) % h.recordSize === 0, "ERR:SLOTS");
  const slots: uint64 = (size - bitmapSize) / h.recordSize;
  assert(index + n <= slots, "ERR:DEAD");

  let i: uint64 = 0;
  while (i < n) {
    assert(hasBit(app, box, index + i), "ERR:DEAD");
    setBit(app, box, index + i, false);
    i += 1;
  }

  let high: uint64 = slots;
  while (high > 0 && !hasBit(app, box, high - 1)) high -= 1;
  if (high === 0) {
    op.AppBox.delete(app, box);
  } else if (high < slots) {
    op.AppBox.resize(app, box, bitmapSize + high * h.recordSize);
  }
}

function free(app: uint64, name: string, h: Header, ids: bytes): uint64 {
  assert(ids.length % h.idWidth === 0, "ERR:DATALEN");
  let slotHigh: uint64 = h.slotHigh;
  let at: uint64 = 0;
  while (at < ids.length) {
    const first: uint64 = op.btoi(op.extract(ids, at, h.idWidth));
    const box: uint64 = first / h.slotsPerBox;
    let n: uint64 = 1;
    at += h.idWidth;
    while (
      at < ids.length &&
      (first + n) / h.slotsPerBox === box &&
      op.btoi(op.extract(ids, at, h.idWidth)) === first + n
    ) {
      n += 1;
      at += h.idWidth;
    }
    freeRun(app, name, h, first, n);
  }

  while (slotHigh > 0) {
    const slotBox: uint64 = (slotHigh - 1) / h.slotsPerBox;
    const base: uint64 = slotBox * h.slotsPerBox;
    const box = slotsName(name, slotBox);
    const [size, found] = op.AppBox.length(app, box);
    if (!found) {
      slotHigh = base;
      continue;
    }
    const bitmapSize: uint64 = (h.slotsPerBox + 7) / 8;
    assert(size >= bitmapSize, "ERR:SLOTS");
    const slots: uint64 = (size - bitmapSize) / h.recordSize;
    let i: uint64 = slotHigh - base;
    if (i > slots) i = slots;
    while (i > 0 && !hasBit(app, box, i - 1)) i -= 1;
    if (i > 0) {
      slotHigh = base + i;
      break;
    }
    slotHigh = base;
  }
  if (slotHigh !== h.slotHigh) {
    op.AppBox.replace(app, metaName(name), OFF_SLOT_HIGH, u32(slotHigh));
  }
  return slotHigh;
}

/** Creates an empty list of records of `recordSize` bytes. */
export function create(
  app: uint64,
  name: string,
  recordSize: uint64,
  idWidth: uint64,
  recordType: string,
): void {
  assert(recordSize > 0 && recordSize <= MAX_RECORD, "ERR:SIZE");
  const slotsPerBox: uint64 = 16384 / (8 * recordSize + 1);
  createHeader(
    app,
    name,
    FIXED_LAYOUT,
    idWidth,
    slotsPerBox,
    recordSize,
    recordType,
  );
}

/** Inserts whole fixed-size records before position `pos`, taking named free ids first. */
export function insert(
  app: uint64,
  name: string,
  pos: uint64,
  records: bytes,
  reuse: bytes,
): bytes {
  const h: Header = readHeader(app, name);
  assert(h.layout === FIXED_LAYOUT, "ERR:LAYOUT");
  assert(pos <= h.count, "ERR:OOB");
  assert(records.length % h.recordSize === 0, "ERR:DATALEN");
  const count: uint64 = records.length / h.recordSize;
  assert(reuse.length % h.idWidth === 0, "ERR:DATALEN");
  const reused: uint64 = reuse.length / h.idWidth;
  assert(reused <= count, "ERR:DATALEN");
  assert(count * h.idWidth <= MAX_RUN, "ERR:RUNLEN");
  if (count === 0) return Bytes();

  const maxId: uint64 = h.idWidth === 2 ? 65536 : 4294967296;
  let high: uint64 = h.slotHigh;
  let ids = Bytes();
  let reuseAt: uint64 = 0;
  let dataAt: uint64 = 0;
  while (reuseAt < reuse.length) {
    const id: uint64 = op.btoi(op.extract(reuse, reuseAt, h.idWidth));
    assert(id < maxId, "ERR:IDFULL");
    putRecord(
      app,
      name,
      h,
      id,
      op.substring(records, dataAt, dataAt + h.recordSize),
    );
    ids = ids.concat(uint(id, h.idWidth));
    if (id >= high) high = id + 1;
    reuseAt += h.idWidth;
    dataAt += h.recordSize;
  }

  const freshCount: uint64 = count - reused;
  assert(high + freshCount <= maxId, "ERR:IDFULL");
  const freshIds = idsFrom(high, freshCount, h.idWidth);
  const bitmapSize: uint64 = (h.slotsPerBox + 7) / 8;
  let remaining: uint64 = freshCount;

  while (remaining > 0) {
    const slotBox: uint64 = high / h.slotsPerBox;
    const first: uint64 = high % h.slotsPerBox;
    let take: uint64 = h.slotsPerBox - first;
    if (take > remaining) take = remaining;
    const box = slotsName(name, slotBox);
    const [size, found] = op.AppBox.length(app, box);
    let inBox: uint64 = 0;
    if (found) {
      assert(size >= bitmapSize, "ERR:SLOTS");
      assert((size - bitmapSize) % h.recordSize === 0, "ERR:SLOTS");
      inBox = (size - bitmapSize) / h.recordSize;
    } else {
      op.AppBox.put(app, box, op.bzero(bitmapSize));
    }
    assert(inBox === first, "ERR:SLOTS");

    const nextInBox: uint64 = first + take;
    const nextSize: uint64 = bitmapSize + nextInBox * h.recordSize;
    op.AppBox.resize(app, box, nextSize);
    op.AppBox.replace(
      app,
      box,
      bitmapSize + first * h.recordSize,
      op.substring(records, dataAt, dataAt + take * h.recordSize),
    );
    setRunBits(app, box, first, take);
    high += take;
    remaining -= take;
    dataAt += take * h.recordSize;
  }

  ids = ids.concat(freshIds);
  if (ids.length > 0) orderInsert(app, name, h, pos, ids, high);
  return ids;
}

/** Reads the record of a live id from its fixed-size slot box. */
export function get(app: uint64, name: string, id: uint64): bytes {
  const h: Header = readHeader(app, name);
  assert(h.layout === FIXED_LAYOUT, "ERR:LAYOUT");
  assert(id < h.slotHigh, "ERR:DEAD");
  const slot: uint64 = id % h.slotsPerBox;
  const box = slotsName(name, id / h.slotsPerBox);
  const [, found] = op.AppBox.length(app, box);
  assert(found, "ERR:DEAD");
  const bit: uint64 = op.getByte(op.AppBox.extract(app, box, slot / 8, 1), 0);
  assert((bit & op.getByte(BIT_MASKS, slot % 8)) !== 0, "ERR:DEAD");
  const bitmapSize: uint64 = (h.slotsPerBox + 7) / 8;
  return op.AppBox.extract(
    app,
    box,
    bitmapSize + slot * h.recordSize,
    h.recordSize,
  );
}

/** Overwrites one live fixed-size record in place. */
export function set(
  app: uint64,
  name: string,
  id: uint64,
  record: bytes,
): void {
  const h: Header = readHeader(app, name);
  assert(h.layout === FIXED_LAYOUT, "ERR:LAYOUT");
  assert(record.length === h.recordSize, "ERR:DATALEN");
  assert(id < h.slotHigh, "ERR:DEAD");
  const index: uint64 = id % h.slotsPerBox;
  const box = slotsName(name, id / h.slotsPerBox);
  const [, found] = op.AppBox.length(app, box);
  assert(found && hasBit(app, box, index), "ERR:DEAD");
  const bitmapSize: uint64 = (h.slotsPerBox + 7) / 8;
  op.AppBox.replace(app, box, bitmapSize + index * h.recordSize, record);
}

/** The lowest free id in `slotBox`, or `slotHigh` if it has none below it. */
export function firstFree(app: uint64, name: string, slotBox: uint64): uint64 {
  const h: Header = readHeader(app, name);
  assert(h.layout === FIXED_LAYOUT, "ERR:LAYOUT");
  const base: uint64 = slotBox * h.slotsPerBox;
  if (base >= h.slotHigh) return h.slotHigh;
  const box = slotsName(name, slotBox);
  const [size, found] = op.AppBox.length(app, box);
  if (!found) return base;
  const bitmapSize: uint64 = (h.slotsPerBox + 7) / 8;
  assert(size >= bitmapSize, "ERR:SLOTS");
  assert((size - bitmapSize) % h.recordSize === 0, "ERR:SLOTS");
  const slots: uint64 = (size - bitmapSize) / h.recordSize;
  let i: uint64 = 0;
  while (i < slots && base + i < h.slotHigh) {
    if (!hasBit(app, box, i)) return base + i;
    i += 1;
  }
  if (base + slots < h.slotHigh) return base + slots;
  return h.slotHigh;
}

/** The first half of a fixed-size remove: take ids out of the order index. */
export function unlink(
  app: uint64,
  name: string,
  pos: uint64,
  n: uint64,
): bytes {
  const h: Header = readHeader(app, name);
  assert(h.layout === FIXED_LAYOUT, "ERR:LAYOUT");
  return orderRemove(app, name, h, pos, n);
}

/** The second half of a fixed-size remove: clear the bits of the removed ids. */
export function release(app: uint64, name: string, ids: bytes): void {
  const h: Header = readHeader(app, name);
  assert(h.layout === FIXED_LAYOUT, "ERR:LAYOUT");
  free(app, name, h, ids);
}

/** Removes a run and frees its slot bits without moving other record bytes. */
export function remove(
  app: uint64,
  name: string,
  pos: uint64,
  n: uint64,
): uint64 {
  const h: Header = readHeader(app, name);
  assert(h.layout === FIXED_LAYOUT, "ERR:LAYOUT");
  free(app, name, h, orderRemove(app, name, h, pos, n));
  return h.count - n;
}

/** Deletes the pages and slot boxes of a fixed-size list in bounded steps. */
export function drop(app: uint64, name: string, maxBoxes: uint64): uint64 {
  const meta = metaName(name);
  const [length, found] = op.AppBox.length(app, meta);
  assert(found, "ERR:NEXIST");
  const fixed = op.AppBox.extract(app, meta, 0, HEADER_SIZE);
  const marker: uint64 = op.getByte(fixed, 0);
  const layout: uint64 = marker & 0x7f;
  assert(layout !== 1, "ERR:LAYOUT");
  assert(layout === FIXED_LAYOUT, "ERR:NEXIST");
  if ((marker & DROPPING) === 0) {
    op.AppBox.replace(app, meta, 0, Bytes.fromHex("82"));
  }

  const slotsPerBox: uint64 = op.extractUint16(fixed, 2);
  let slotHigh: uint64 = op.extractUint32(fixed, OFF_SLOT_HIGH);
  let pageCount: uint64 = op.extractUint16(fixed, OFF_PAGE_COUNT);
  let metaLength: uint64 = length;
  let left: uint64 = maxBoxes;

  while (pageCount > 0 && left > 0) {
    metaLength -= 4;
    op.AppBox.delete(
      app,
      orderName(name, op.btoi(op.AppBox.extract(app, meta, metaLength, 2))),
    );
    pageCount -= 1;
    left -= 1;
  }
  if (metaLength !== length) op.AppBox.resize(app, meta, metaLength);

  while (slotHigh > 0 && left > 0) {
    const slotBox: uint64 = (slotHigh - 1) / slotsPerBox;
    op.AppBox.delete(app, slotsName(name, slotBox));
    slotHigh = slotBox * slotsPerBox;
    left -= 1;
  }

  if (pageCount === 0 && slotHigh === 0 && left > 0) {
    op.AppBox.delete(app, meta);
    return 0;
  }
  op.AppBox.replace(app, meta, OFF_SLOT_HIGH, u32(slotHigh));
  op.AppBox.replace(app, meta, OFF_PAGE_COUNT, u16(pageCount));
  return pageCount + (slotHigh + slotsPerBox - 1) / slotsPerBox + 1;
}
