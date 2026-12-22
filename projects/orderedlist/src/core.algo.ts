import {
  assert,
  BigUint,
  Bytes,
  err,
  op,
} from "@algorandfoundation/algorand-typescript";
import type {
  biguint,
  bytes,
  uint64,
} from "@algorandfoundation/algorand-typescript";

/**
 * The boxes of an OrderedList, and the primitives that read and write them.
 *
 * Every function takes the id of the app that owns the boxes and reaches them
 * with the `app_box_*` opcodes (AVM 13), so a host passes its own id and a
 * janitor app of the same creator passes the id of the host.
 *
 * The list `name` is four kinds of box, all named in ARC-87 notation behind
 * one prefix:
 *
 * - `q_<name>.meta`: the header, the record type string and the page directory
 * - `q_<name>.order[<pageId>]`: an order page, a run of record ids
 * - `q_<name>.slots[<n>]`: a slot box, a table of end offsets and the records
 * - `q_<name>.spill[<id>]`: one record that does not fit in its slot box
 */

/** The prefix of every box of an OrderedList. */
const PREFIX = "q_";

/** The first byte of the header: the layout version. */
const VERSION: uint64 = 1;
/** The first byte of the header of a list that `drop` is deleting. */
const DROPPING: uint64 = 0;
/** The bytes of the header before the record type string. */
const HEADER_SIZE: uint64 = 24;
const OFF_COUNT: uint64 = 10;
export const OFF_SLOT_HIGH: uint64 = 14;
export const OFF_NEXT_PAGE_ID: uint64 = 18;
export const OFF_PAGE_COUNT: uint64 = 20;

/** One box reference covers a box of this size. */
const BOX_SIZE: uint64 = 2048;
/** An append fills a slot box up to this size; the rest is room to grow. */
const SLOT_FILL: uint64 = 1536;
/** A record and its two length bytes are one AVM value. */
const MAX_RECORD: uint64 = 4094;
/** The most directory bytes that one read loads. */
export const CHUNK: uint64 = 4096;

/** Bit 15 of a table entry: the slot holds a record. */
export const LIVE: uint64 = 0x8000;
/** Bit 14 of a table entry: the record is in its spill box. */
export const SPILLED: uint64 = 0x4000;
/** The low bits of a table entry: where the record ends in the slot box. */
export const OFFSET: uint64 = 0x3fff;

/** 32 table entries of 1: a multiple of it is 32 entries of one value. */
const ONES = Bytes.fromHex(
  "00010001000100010001000100010001000100010001000100010001000100010001000100010001000100010001000100010001000100010001000100010001",
);
/** The spilled bit of 32 table entries. */
const SPILLS = Bytes.fromHex(
  "40004000400040004000400040004000400040004000400040004000400040004000400040004000400040004000400040004000400040004000400040004000",
);

/** The fixed fields of `q_<name>.meta`, and the length of the box. */
export type Header = {
  /** Bytes of a record id in an order page: 2 or 4. */
  idWidth: uint64;
  /** Ids of one slot box: the slot box of `id` is `id / slotsPerBox`. */
  slotsPerBox: uint64;
  /** The size that an append fills a slot box to. */
  slotFill: uint64;
  /** The most ids of one order page. */
  pageCap: uint64;
  /** The ids that an append fills an order page to. */
  pageFill: uint64;
  /** Live records. */
  count: uint64;
  /** The first id above every live id. */
  slotHigh: uint64;
  /** The id of the next order page. */
  nextPageId: uint64;
  /** Entries of the page directory. */
  pageCount: uint64;
  /** Where the page directory starts in the box. */
  dirOffset: uint64;
  /** The length of the box: the directory ends here. */
  metaLength: uint64;
};

function decimal(value: uint64): bytes {
  const digit = op.extract(Bytes("0123456789"), value % 10, 1);
  if (value < 10) return digit;
  return decimal(value / 10).concat(digit);
}

function uint(value: uint64, width: uint64): bytes {
  return op.extract(op.itob(value), 8 - width, width);
}

export function u16(value: uint64): bytes {
  return op.extract(op.itob(value), 6, 2);
}

export function u32(value: uint64): bytes {
  return op.extract(op.itob(value), 4, 4);
}

function numbered(name: string, segment: string, n: uint64): bytes {
  return Bytes(PREFIX)
    .concat(Bytes(name))
    .concat(Bytes(segment))
    .concat(decimal(n))
    .concat(Bytes("]"));
}

/** `q_<name>.meta` */
export function metaName(name: string): bytes {
  return Bytes(PREFIX).concat(Bytes(name)).concat(Bytes(".meta"));
}

/** `q_<name>.order[<pageId>]` */
export function orderName(name: string, pageId: uint64): bytes {
  return numbered(name, ".order[", pageId);
}

/** `q_<name>.slots[<slotBox>]` */
export function slotsName(name: string, slotBox: uint64): bytes {
  return numbered(name, ".slots[", slotBox);
}

/** `q_<name>.spill[<id>]` */
export function spillName(name: string, id: uint64): bytes {
  return numbered(name, ".spill[", id);
}

export function exists(app: uint64, name: string): boolean {
  const [, found] = op.AppBox.length(app, metaName(name));
  return found;
}

/**
 * Creates an empty list. `sizeHint` is the expected size of a record: it
 * sets how many ids share a slot box and never changes after.
 */
export function create(
  app: uint64,
  name: string,
  sizeHint: uint64,
  idWidth: uint64,
  recordType: string,
): void {
  const meta = metaName(name);
  const [, found] = op.AppBox.length(app, meta);
  assert(!found, "ERR:EXISTS");
  assert(idWidth === 2 || idWidth === 4, "ERR:IDWIDTH");
  assert(sizeHint <= MAX_RECORD, "ERR:SIZE");

  let slotsPerBox: uint64 = (SLOT_FILL - 2) / (sizeHint + 2);
  if (slotsPerBox === 0) slotsPerBox = 1;
  const pageCap: uint64 = BOX_SIZE / idWidth;
  const pageFill: uint64 = (pageCap * 3) / 4;
  const type = Bytes(recordType);

  op.AppBox.put(
    app,
    meta,
    uint(VERSION, 1)
      .concat(uint(idWidth, 1))
      .concat(u16(slotsPerBox))
      .concat(u16(SLOT_FILL))
      .concat(u16(pageCap))
      .concat(u16(pageFill))
      .concat(op.bzero(12))
      .concat(u16(HEADER_SIZE + type.length))
      .concat(type),
  );
}

export function readHeader(app: uint64, name: string): Header {
  const meta = metaName(name);
  const [metaLength, found] = op.AppBox.length(app, meta);
  assert(found, "ERR:NEXIST");
  const fixed = op.AppBox.extract(app, meta, 0, HEADER_SIZE);
  assert(op.getByte(fixed, 0) === VERSION, "ERR:NEXIST");
  return {
    idWidth: op.getByte(fixed, 1),
    slotsPerBox: op.extractUint16(fixed, 2),
    slotFill: op.extractUint16(fixed, 4),
    pageCap: op.extractUint16(fixed, 6),
    pageFill: op.extractUint16(fixed, 8),
    count: op.extractUint32(fixed, 10),
    slotHigh: op.extractUint32(fixed, 14),
    nextPageId: op.extractUint16(fixed, 18),
    pageCount: op.extractUint16(fixed, 20),
    dirOffset: op.extractUint16(fixed, 22),
    metaLength,
  };
}

export function count(app: uint64, name: string): uint64 {
  return readHeader(app, name).count;
}

/** The ids of one slot box of a list, from its header. */
function slotsPerBoxOf(app: uint64, name: string): uint64 {
  const meta = metaName(name);
  const [, found] = op.AppBox.length(app, meta);
  assert(found, "ERR:NEXIST");
  const start = op.AppBox.extract(app, meta, 0, 4);
  assert(op.getByte(start, 0) === VERSION, "ERR:NEXIST");
  return op.extractUint16(start, 2);
}

/** `n` table entries, 32 at most, each of `value`. */
function lanes32(value: uint64, n: uint64): bytes {
  const product: biguint =
    BigUint(op.itob(value)) * BigUint(op.extract(ONES, 64 - 2 * n, 2 * n));
  return op.bzero(2 * n).bitwiseOr(Bytes(product));
}

/** `n` table entries, each of `value`: the entries of free slots. */
function lanes(value: uint64, n: uint64): bytes {
  if (value === 0) return op.bzero(2 * n);
  let out = Bytes();
  let left: uint64 = n;
  while (left > 0) {
    const take: uint64 = left > 32 ? 32 : left;
    out = out.concat(lanes32(value, take));
    left -= take;
  }
  return out;
}

/**
 * Moves the end offsets of the table entries `from` to `k` of a slot box by
 * `delta` bytes, up when `grow` and down otherwise. An entry is two bytes
 * and an offset stays under 2^14, so 32 entries are one 64-byte number and a
 * sum or a difference of two such numbers never carries from one entry to
 * the next: the shift is one `b+` or `b-` for 32 entries, not a loop.
 */
export function shift(
  app: uint64,
  box: bytes,
  from: uint64,
  k: uint64,
  delta: uint64,
  grow: boolean,
): void {
  if (from >= k || delta === 0) return;
  const at: uint64 = 2 + 2 * from;
  const table = op.AppBox.extract(app, box, at, 2 * (k - from));
  let out = Bytes();
  let i: uint64 = 0;
  while (i < table.length) {
    let size: uint64 = table.length - i;
    if (size > 64) size = 64;
    const entries: biguint = BigUint(op.substring(table, i, i + size));
    const step: biguint =
      BigUint(op.itob(delta)) * BigUint(op.extract(ONES, 64 - size, size));
    const moved: biguint = grow ? entries + step : entries - step;
    out = out.concat(op.bzero(size).bitwiseOr(Bytes(moved)));
    i += size;
  }
  op.AppBox.replace(app, box, at, out);
}

/**
 * Slot `index` of a slot box: the entries of the box, where the record of
 * the slot starts, and the table entry of the slot, which is 0 when the
 * table does not reach the slot.
 */
export function slot(
  app: uint64,
  box: bytes,
  index: uint64,
): [uint64, uint64, uint64] {
  const k: uint64 = op.btoi(op.AppBox.extract(app, box, 0, 2));
  if (index >= k) return [k, 0, 0];
  if (index === 0) return [k, 0, op.btoi(op.AppBox.extract(app, box, 2, 2))];
  // A record starts where the record of the slot before it ends.
  const pair = op.AppBox.extract(app, box, 2 * index, 4);
  return [k, op.extractUint16(pair, 0) & OFFSET, op.extractUint16(pair, 2)];
}

/**
 * Writes the entries and the bytes of new records at the end of a slot box
 * that has `k` entries and `body` bytes of records: one write for all the
 * records that an insert puts in the box.
 */
function flush(
  app: uint64,
  box: bytes,
  k: uint64,
  body: uint64,
  entries: bytes,
  data: bytes,
): void {
  if (entries.length === 0) return;
  if (k === 0) {
    op.AppBox.put(
      app,
      box,
      u16(entries.length / 2)
        .concat(entries)
        .concat(data),
    );
    return;
  }
  const tableEnd: uint64 = 2 + 2 * k;
  op.AppBox.resize(app, box, tableEnd + body + entries.length + data.length);
  op.AppBox.splice(app, box, tableEnd, 0, entries);
  if (data.length > 0) {
    op.AppBox.replace(app, box, tableEnd + entries.length + body, data);
  }
  op.AppBox.replace(app, box, 0, u16(k + entries.length / 2));
}

/**
 * Gives fresh ids, from `slotHigh` on, to the records of a run from byte
 * `from` on. A slot box takes records until it has `slotsPerBox` of them or
 * would pass `slotFill`; the ids that it leaves unused stay free. A record
 * that fits in no slot box goes to its spill box.
 *
 * @returns the ids, `idWidth` bytes each, and the new `slotHigh`
 */
function allocate(
  app: uint64,
  name: string,
  h: Header,
  slotHigh: uint64,
  records: bytes,
  from: uint64,
): [bytes, uint64] {
  const maxId: uint64 = h.idWidth === 2 ? 65536 : 4294967296;
  let id: uint64 = slotHigh;
  let slotBox: uint64 = id / h.slotsPerBox;
  let box = slotsName(name, slotBox);
  // The entries and the record bytes that the box has already.
  let k: uint64 = 0;
  let body: uint64 = 0;
  const [size, found] = op.AppBox.length(app, box);
  if (found) {
    k = op.btoi(op.AppBox.extract(app, box, 0, 2));
    body = size - 2 - 2 * k;
  }
  assert(id % h.slotsPerBox === k, "ERR:SLOTS");

  // What this call adds to the box, written once per box by `flush`.
  let entries = Bytes();
  let data = Bytes();
  let ids = Bytes();
  let at: uint64 = from;
  while (at < records.length) {
    assert(at + 2 <= records.length, "ERR:DATALEN");
    const length: uint64 = op.extractUint16(records, at);
    at += 2;
    assert(
      length <= MAX_RECORD && at + length <= records.length,
      "ERR:DATALEN",
    );
    const spills: boolean = length + 4 > BOX_SIZE;
    const inline: uint64 = spills ? 0 : length;
    const pending: uint64 = k + entries.length / 2;
    if (
      pending >= h.slotsPerBox ||
      (pending > 0 &&
        2 * pending + 4 + body + data.length + inline > h.slotFill)
    ) {
      flush(app, box, k, body, entries, data);
      slotBox += 1;
      box = slotsName(name, slotBox);
      id = slotBox * h.slotsPerBox;
      k = 0;
      body = 0;
      entries = Bytes();
      data = Bytes();
    }
    assert(id < maxId, "ERR:IDFULL");

    const record = op.substring(records, at, at + length);
    const end: uint64 = body + data.length + inline;
    if (spills) {
      op.AppBox.put(app, spillName(name, id), record);
      entries = entries.concat(u16(LIVE + SPILLED + end));
    } else {
      data = data.concat(record);
      entries = entries.concat(u16(LIVE + end));
    }
    ids = ids.concat(uint(id, h.idWidth));
    at += length;
    id += 1;
  }
  flush(app, box, k, body, entries, data);
  return [ids, ids.length > 0 ? id : slotHigh];
}

/**
 * Puts a record in the free slot `id` that the caller names. The record
 * stays in the slot box when the box has room for it, up to the size that
 * one box reference covers, and goes to its spill box otherwise.
 */
function reuse(
  app: uint64,
  name: string,
  h: Header,
  id: uint64,
  record: bytes,
): void {
  const box = slotsName(name, id / h.slotsPerBox);
  const index: uint64 = id % h.slotsPerBox;
  const length: uint64 = record.length;
  const [size, found] = op.AppBox.length(app, box);
  let k: uint64 = 0;
  if (found) k = op.btoi(op.AppBox.extract(app, box, 0, 2));

  if (index < k) {
    // A free slot inside the table: its entry is where its record starts.
    const start: uint64 = op.btoi(
      op.AppBox.extract(app, box, 2 + 2 * index, 2),
    );
    assert(start < LIVE, "ERR:INUSE");
    if (size + length <= BOX_SIZE) {
      if (length > 0) {
        op.AppBox.resize(app, box, size + length);
        op.AppBox.splice(app, box, 2 + 2 * k + start, 0, record);
      }
      op.AppBox.replace(app, box, 2 + 2 * index, u16(LIVE + start + length));
      shift(app, box, index + 1, k, length, true);
    } else {
      op.AppBox.replace(app, box, 2 + 2 * index, u16(LIVE + SPILLED + start));
      op.AppBox.put(app, spillName(name, id), record);
    }
    return;
  }

  // A slot past the table: the table grows to it over free entries.
  const body: uint64 = found ? size - 2 - 2 * k : 0;
  const base: uint64 = found ? size : 2;
  const pad: uint64 = index - k;
  const inline: boolean = base + 2 * pad + 2 + length <= BOX_SIZE;
  const added = lanes(body, pad).concat(
    inline ? u16(LIVE + body + length) : u16(LIVE + SPILLED + body),
  );
  if (!inline) op.AppBox.put(app, spillName(name, id), record);
  if (!found) {
    op.AppBox.put(
      app,
      box,
      u16(index + 1)
        .concat(added)
        .concat(inline ? record : Bytes()),
    );
    return;
  }
  const grown: uint64 = size + added.length + (inline ? length : 0);
  op.AppBox.resize(app, box, grown);
  op.AppBox.splice(app, box, 2 + 2 * k, 0, added);
  if (inline && length > 0) {
    op.AppBox.replace(app, box, grown - length, record);
  }
  op.AppBox.replace(app, box, 0, u16(index + 1));
}

/**
 * Frees the `n` ids from `first` on, which share a slot box: one splice
 * takes their bytes out, and their spill boxes go. Free slots at the end of
 * the table leave it, and a slot box without entries is deleted.
 *
 * @returns `slotHigh`, lowered when the box is the last one with live ids
 */
function freeRun(
  app: uint64,
  name: string,
  h: Header,
  first: uint64,
  n: uint64,
  slotHigh: uint64,
): uint64 {
  const slotBox: uint64 = first / h.slotsPerBox;
  const a: uint64 = first % h.slotsPerBox;
  const b: uint64 = a + n;
  const box = slotsName(name, slotBox);
  const [size, found] = op.AppBox.length(app, box);
  assert(found, "ERR:DEAD");
  const k: uint64 = op.btoi(op.AppBox.extract(app, box, 0, 2));
  assert(b <= k, "ERR:DEAD");

  const start: uint64 =
    a === 0 ? 0 : op.btoi(op.AppBox.extract(app, box, 2 * a, 2)) & OFFSET;
  const run = op.AppBox.extract(app, box, 2 + 2 * a, 2 * n);
  let i: uint64 = 0;
  while (i < run.length) {
    const entry: uint64 = op.extractUint16(run, i);
    assert(entry >= LIVE, "ERR:DEAD");
    if ((entry & SPILLED) !== 0) {
      op.AppBox.delete(app, spillName(name, first + i / 2));
    }
    i += 2;
  }
  const length: uint64 =
    (op.extractUint16(run, run.length - 2) & OFFSET) - start;

  if (b < k) {
    if (length > 0) {
      op.AppBox.splice(app, box, 2 + 2 * k + start, length, Bytes());
      op.AppBox.resize(app, box, size - length);
    }
    op.AppBox.replace(app, box, 2 + 2 * a, lanes(start, n));
    shift(app, box, b, k, length, false);
    return slotHigh;
  }

  // The run ends the table: it leaves, and so do the free slots before it.
  let keep: uint64 = a;
  while (keep > 0 && op.btoi(op.AppBox.extract(app, box, 2 * keep, 2)) < LIVE) {
    keep -= 1;
  }
  if (keep === 0) {
    op.AppBox.delete(app, box);
  } else {
    // The bytes of the run are the last of the box, so cutting the entries
    // out of the table and the box down takes both.
    op.AppBox.splice(app, box, 2 + 2 * keep, 2 * (k - keep), Bytes());
    op.AppBox.resize(app, box, size - length - 2 * (k - keep));
    op.AppBox.replace(app, box, 0, u16(keep));
  }
  if (slotBox === (slotHigh - 1) / h.slotsPerBox) {
    return slotBox * h.slotsPerBox + keep;
  }
  return slotHigh;
}

/** Frees the slots of `ids`: one `freeRun` for each run of consecutive ids. */
function free(app: uint64, name: string, h: Header, ids: bytes): void {
  const w: uint64 = h.idWidth;
  let slotHigh: uint64 = h.slotHigh;
  let at: uint64 = 0;
  while (at < ids.length) {
    const first: uint64 = op.btoi(op.extract(ids, at, w));
    let n: uint64 = 1;
    at += w;
    while (
      at < ids.length &&
      (first + n) % h.slotsPerBox !== 0 &&
      op.btoi(op.extract(ids, at, w)) === first + n
    ) {
      n += 1;
      at += w;
    }
    slotHigh = freeRun(app, name, h, first, n, slotHigh);
  }
  if (slotHigh !== h.slotHigh) {
    op.AppBox.replace(app, metaName(name), OFF_SLOT_HIGH, u32(slotHigh));
  }
}

/** Writes the counters of the header that an insert changes. */
function writeCounters(
  app: uint64,
  meta: bytes,
  live: uint64,
  slotHigh: uint64,
  nextPageId: uint64,
  pageCount: uint64,
): void {
  op.AppBox.replace(
    app,
    meta,
    OFF_COUNT,
    u32(live)
      .concat(u32(slotHigh))
      .concat(u16(nextPageId))
      .concat(u16(pageCount)),
  );
}

/**
 * The order page of position `pos`, as its index in the directory, and the
 * ids of the page that come before the position. `pos` is below the count.
 */
function locate(
  app: uint64,
  meta: bytes,
  h: Header,
  pos: uint64,
): [uint64, uint64] {
  let rest: uint64 = pos;
  let page: uint64 = 0;
  let at: uint64 = h.dirOffset;
  while (at < h.metaLength) {
    let length: uint64 = h.metaLength - at;
    if (length > CHUNK) length = CHUNK;
    const entries = op.AppBox.extract(app, meta, at, length);
    let i: uint64 = 0;
    while (i < length) {
      const ids: uint64 = op.extractUint16(entries, i + 2);
      if (rest < ids) return [page, rest];
      rest -= ids;
      page += 1;
      i += 4;
    }
    at += length;
  }
  err("ERR:ORDER");
}

/**
 * Puts `ids` after the last id of the order index, filling the last page and
 * then new pages to `pageFill`, and writes the counters of the header.
 */
function orderAppend(
  app: uint64,
  name: string,
  h: Header,
  ids: bytes,
  slotHigh: uint64,
): void {
  const meta = metaName(name);
  const fill: uint64 = h.pageFill * h.idWidth;
  let at: uint64 = 0;
  let metaLength = h.metaLength;
  let nextPageId = h.nextPageId;
  let pageCount = h.pageCount;

  if (pageCount > 0 && ids.length > 0) {
    const entry = op.AppBox.extract(app, meta, metaLength - 4, 4);
    const used: uint64 = op.extractUint16(entry, 2) * h.idWidth;
    if (used < fill) {
      at = fill - used;
      if (at > ids.length) at = ids.length;
      const page = orderName(name, op.extractUint16(entry, 0));
      op.AppBox.resize(app, page, used + at);
      op.AppBox.replace(app, page, used, op.substring(ids, 0, at));
      op.AppBox.replace(
        app,
        meta,
        metaLength - 2,
        u16((used + at) / h.idWidth),
      );
    }
  }
  while (at < ids.length) {
    let take: uint64 = ids.length - at;
    if (take > fill) take = fill;
    assert(nextPageId < 65536, "ERR:PAGEID");
    op.AppBox.put(
      app,
      orderName(name, nextPageId),
      op.substring(ids, at, at + take),
    );
    op.AppBox.resize(app, meta, metaLength + 4);
    op.AppBox.replace(
      app,
      meta,
      metaLength,
      u16(nextPageId).concat(u16(take / h.idWidth)),
    );
    metaLength += 4;
    nextPageId += 1;
    pageCount += 1;
    at += take;
  }
  writeCounters(
    app,
    meta,
    h.count + ids.length / h.idWidth,
    slotHigh,
    nextPageId,
    pageCount,
  );
}

/**
 * Puts `ids` before position `pos` of the order index and writes the
 * counters of the header. The ids go into the page of the position. When
 * the page would pass `pageCap`, its ids and the new ones are cut into
 * pages of `pageFill` at most, and the directory gains an entry for each.
 */
function orderInsert(
  app: uint64,
  name: string,
  h: Header,
  pos: uint64,
  ids: bytes,
  slotHigh: uint64,
): void {
  assert(ids.length <= BOX_SIZE, "ERR:RUNLEN");
  if (pos === h.count) {
    orderAppend(app, name, h, ids, slotHigh);
    return;
  }
  const w: uint64 = h.idWidth;
  const n: uint64 = ids.length / w;
  const meta = metaName(name);
  const [index, rest] = locate(app, meta, h, pos);
  const entryAt: uint64 = h.dirOffset + 4 * index;
  const entry = op.AppBox.extract(app, meta, entryAt, 4);
  const pageId: uint64 = op.extractUint16(entry, 0);
  const c: uint64 = op.extractUint16(entry, 2);
  const page = orderName(name, pageId);
  let nextPageId = h.nextPageId;
  let pageCount = h.pageCount;

  if (c + n <= h.pageCap) {
    op.AppBox.resize(app, page, (c + n) * w);
    op.AppBox.splice(app, page, rest * w, 0, ids);
    op.AppBox.replace(app, meta, entryAt + 2, u16(c + n));
  } else {
    const old = op.AppBox.extract(app, page, 0, c * w);
    const all = op
      .substring(old, 0, rest * w)
      .concat(ids)
      .concat(op.substring(old, rest * w, old.length));
    const total: uint64 = c + n;
    const pages: uint64 = (total + h.pageFill - 1) / h.pageFill;
    const each: uint64 = total / pages;
    const longer: uint64 = total % pages;
    let entries = Bytes();
    let at: uint64 = 0;
    let i: uint64 = 0;
    while (i < pages) {
      const idsOfPage: uint64 = i < longer ? each + 1 : each;
      const take: uint64 = idsOfPage * w;
      const part = op.substring(all, at, at + take);
      if (i === 0) {
        op.AppBox.resize(app, page, take);
        op.AppBox.replace(app, page, 0, part);
        entries = u16(pageId).concat(u16(take / w));
      } else {
        assert(nextPageId < 65536, "ERR:PAGEID");
        op.AppBox.put(app, orderName(name, nextPageId), part);
        entries = entries.concat(u16(nextPageId)).concat(u16(take / w));
        nextPageId += 1;
      }
      at += take;
      i += 1;
    }
    op.AppBox.resize(app, meta, h.metaLength + 4 * (pages - 1));
    op.AppBox.splice(app, meta, entryAt, 4, entries);
    pageCount += pages - 1;
  }
  writeCounters(app, meta, h.count + n, slotHigh, nextPageId, pageCount);
}

/**
 * Takes the `n` ids from position `pos` on out of the order index and
 * writes the counters of the header. A page that loses all its ids is
 * deleted. The page where the run began is then joined with its right
 * neighbour, or its left one when it is the last page, when the two hold no
 * more than `pageFill` ids together.
 *
 * @returns the ids, `idWidth` bytes each
 */
function orderRemove(
  app: uint64,
  name: string,
  h: Header,
  pos: uint64,
  n: uint64,
): bytes {
  const w: uint64 = h.idWidth;
  assert(n * w <= BOX_SIZE, "ERR:RUNLEN");
  assert(pos + n <= h.count, "ERR:OOB");
  if (n === 0) return Bytes();
  const meta = metaName(name);
  const [index, first] = locate(app, meta, h, pos);
  const entryAt: uint64 = h.dirOffset + 4 * index;
  let metaLength = h.metaLength;
  let pageCount = h.pageCount;
  let ids = Bytes();
  let at: uint64 = entryAt;
  let rest: uint64 = first;
  let left: uint64 = n;
  while (left > 0) {
    const entry = op.AppBox.extract(app, meta, at, 4);
    const page = orderName(name, op.extractUint16(entry, 0));
    const c: uint64 = op.extractUint16(entry, 2);
    let take: uint64 = c - rest;
    if (take > left) take = left;
    ids = ids.concat(op.AppBox.extract(app, page, rest * w, take * w));
    if (take === c) {
      op.AppBox.delete(app, page);
      op.AppBox.splice(app, meta, at, 4, Bytes());
      metaLength -= 4;
      op.AppBox.resize(app, meta, metaLength);
      pageCount -= 1;
    } else {
      op.AppBox.splice(app, page, rest * w, take * w, Bytes());
      op.AppBox.resize(app, page, (c - take) * w);
      op.AppBox.replace(app, meta, at + 2, u16(c - take));
      at += 4;
    }
    rest = 0;
    left -= take;
  }

  // The pair to join: the page at `entryAt` and its right neighbour, or its
  // left one when it is the last page.
  let pairAt: uint64 = entryAt;
  if (entryAt + 8 > metaLength && entryAt > h.dirOffset) pairAt = entryAt - 4;
  if (entryAt < metaLength && pairAt + 8 <= metaLength) {
    const pair = op.AppBox.extract(app, meta, pairAt, 8);
    const a: uint64 = op.extractUint16(pair, 2);
    const b: uint64 = op.extractUint16(pair, 6);
    if (a + b <= h.pageFill) {
      const into = orderName(name, op.extractUint16(pair, 0));
      const from = orderName(name, op.extractUint16(pair, 4));
      const moved = op.AppBox.extract(app, from, 0, b * w);
      op.AppBox.resize(app, into, (a + b) * w);
      op.AppBox.replace(app, into, a * w, moved);
      op.AppBox.delete(app, from);
      op.AppBox.replace(app, meta, pairAt + 2, u16(a + b));
      op.AppBox.splice(app, meta, pairAt + 4, 4, Bytes());
      metaLength -= 4;
      op.AppBox.resize(app, meta, metaLength);
      pageCount -= 1;
    }
  }
  op.AppBox.replace(app, meta, OFF_COUNT, u32(h.count - n));
  op.AppBox.replace(app, meta, OFF_PAGE_COUNT, u16(pageCount));
  return ids;
}

/**
 * Inserts a run of records before position `pos`: each is a 2-byte length
 * and its bytes. The first records take the free ids that `reuse` names, in
 * its order, and the others take fresh ids.
 *
 * @returns the ids of the records, `idWidth` bytes each
 */
export function insert(
  app: uint64,
  name: string,
  pos: uint64,
  records: bytes,
  reused: bytes,
): bytes {
  const h = readHeader(app, name);
  const w: uint64 = h.idWidth;
  assert(pos <= h.count, "ERR:OOB");
  assert(reused.length % w === 0, "ERR:DATALEN");
  const maxId: uint64 = w === 2 ? 65536 : 4294967296;

  let slotHigh: uint64 = h.slotHigh;
  let at: uint64 = 0;
  let r: uint64 = 0;
  while (r < reused.length) {
    assert(at + 2 <= records.length, "ERR:DATALEN");
    const length: uint64 = op.extractUint16(records, at);
    at += 2;
    assert(
      length <= MAX_RECORD && at + length <= records.length,
      "ERR:DATALEN",
    );
    const id: uint64 = op.btoi(op.extract(reused, r, w));
    assert(id < maxId, "ERR:IDFULL");
    reuse(app, name, h, id, op.substring(records, at, at + length));
    if (id >= slotHigh) slotHigh = id + 1;
    at += length;
    r += w;
  }
  const [fresh, high] = allocate(app, name, h, slotHigh, records, at);
  const ids = reused.concat(fresh);
  if (ids.length > 0) orderInsert(app, name, h, pos, ids, high);
  return ids;
}

/**
 * Removes the `n` records from position `pos` on. Their bytes leave the
 * slot boxes in the same call, and their ids are free again.
 *
 * @returns the number of records that the list has left
 */
export function remove(
  app: uint64,
  name: string,
  pos: uint64,
  n: uint64,
): uint64 {
  const h = readHeader(app, name);
  free(app, name, h, orderRemove(app, name, h, pos, n));
  return h.count - n;
}

/**
 * The first half of `remove`: takes the `n` records from position `pos` on
 * out of the order and returns their ids. Their slots are still live, so the
 * list is not valid until `release` has freed every id, in the same call. A
 * host uses the two halves to buy opcode budget between them.
 */
export function unlink(
  app: uint64,
  name: string,
  pos: uint64,
  n: uint64,
): bytes {
  return orderRemove(app, name, readHeader(app, name), pos, n);
}

/** The second half of `remove`: frees the slots of ids that `unlink` returned. */
export function release(app: uint64, name: string, ids: bytes): void {
  free(app, name, readHeader(app, name), ids);
}

/**
 * Moves the `n` records from position `from` on, so that the first of them
 * ends at position `to`. No slot box is written.
 */
export function move(
  app: uint64,
  name: string,
  from: uint64,
  to: uint64,
  n: uint64,
): void {
  const h = readHeader(app, name);
  assert(from + n <= h.count && to + n <= h.count, "ERR:OOB");
  if (n === 0 || from === to) return;
  const ids = orderRemove(app, name, h, from, n);
  const after = readHeader(app, name);
  orderInsert(app, name, after, to, ids, after.slotHigh);
}

/** The record of a live id, from its slot box or its spill box. */
export function get(app: uint64, name: string, id: uint64): bytes {
  const slotsPerBox: uint64 = slotsPerBoxOf(app, name);
  const box = slotsName(name, id / slotsPerBox);
  const [, found] = op.AppBox.length(app, box);
  assert(found, "ERR:DEAD");
  const [k, start, entry] = slot(app, box, id % slotsPerBox);
  assert(entry >= LIVE, "ERR:DEAD");

  if ((entry & SPILLED) !== 0) {
    const [record, spilled] = op.AppBox.get(app, spillName(name, id));
    assert(spilled, "ERR:SPILL");
    return record;
  }
  return op.AppBox.extract(
    app,
    box,
    2 + 2 * k + start,
    (entry & OFFSET) - start,
  );
}

/**
 * Writes the record of a live id; the record may change its length. It
 * stays in its slot box while the box has room, up to the size that one box
 * reference covers, and goes to its spill box otherwise. A spilled record
 * stays spilled.
 */
export function set(
  app: uint64,
  name: string,
  id: uint64,
  record: bytes,
): void {
  const slotsPerBox: uint64 = slotsPerBoxOf(app, name);
  const length: uint64 = record.length;
  assert(length <= MAX_RECORD, "ERR:DATALEN");
  const box = slotsName(name, id / slotsPerBox);
  const index: uint64 = id % slotsPerBox;
  const [size, found] = op.AppBox.length(app, box);
  assert(found, "ERR:DEAD");
  const [k, start, entry] = slot(app, box, index);
  assert(entry >= LIVE, "ERR:DEAD");

  if ((entry & SPILLED) !== 0) {
    const spill = spillName(name, id);
    op.AppBox.delete(app, spill);
    op.AppBox.put(app, spill, record);
    return;
  }
  const at: uint64 = 2 + 2 * k + start;
  const old: uint64 = (entry & OFFSET) - start;
  if (length === old) {
    if (length > 0) op.AppBox.replace(app, box, at, record);
  } else if (size + length <= BOX_SIZE + old) {
    if (length > old) {
      op.AppBox.resize(app, box, size + length - old);
      op.AppBox.splice(app, box, at, old, record);
      shift(app, box, index, k, length - old, true);
    } else {
      op.AppBox.splice(app, box, at, old, record);
      op.AppBox.resize(app, box, size + length - old);
      shift(app, box, index, k, old - length, false);
    }
  } else {
    // The box has no room: the record leaves it for its spill box.
    op.AppBox.splice(app, box, at, old, Bytes());
    op.AppBox.resize(app, box, size - old);
    op.AppBox.replace(app, box, 2 + 2 * index, u16(LIVE + SPILLED + start));
    shift(app, box, index + 1, k, old, false);
    op.AppBox.put(app, spillName(name, id), record);
  }
}

/** The id at a position: a walk of the page directory, then one page read. */
export function idAt(app: uint64, name: string, pos: uint64): uint64 {
  const h = readHeader(app, name);
  assert(pos < h.count, "ERR:OOB");
  const meta = metaName(name);
  const [index, rest] = locate(app, meta, h, pos);
  const pageId: uint64 = op.btoi(
    op.AppBox.extract(app, meta, h.dirOffset + 4 * index, 2),
  );
  return op.btoi(
    op.AppBox.extract(
      app,
      orderName(name, pageId),
      rest * h.idWidth,
      h.idWidth,
    ),
  );
}

/**
 * The lowest free id of a slot box, for an insert to reuse, or `slotHigh`
 * when the box has none below it.
 */
export function firstFree(app: uint64, name: string, slotBox: uint64): uint64 {
  const h = readHeader(app, name);
  const base: uint64 = slotBox * h.slotsPerBox;
  if (base >= h.slotHigh) return h.slotHigh;
  const box = slotsName(name, slotBox);
  const [, found] = op.AppBox.length(app, box);
  if (!found) return base;
  const k: uint64 = op.btoi(op.AppBox.extract(app, box, 0, 2));
  const table = op.AppBox.extract(app, box, 2, 2 * k);
  let i: uint64 = 0;
  while (i < table.length) {
    if (op.extractUint16(table, i) < LIVE) return base + i / 2;
    i += 2;
  }
  if (k < h.slotsPerBox && base + k < h.slotHigh) return base + k;
  return h.slotHigh;
}

/**
 * Deletes a list in steps of `maxBoxes` boxes at most, the slot boxes that
 * it looks for and does not find included. The first call ends
 * the list: from then on every other call fails with `ERR:NEXIST`, and the
 * name stays taken until the last box is gone. The order pages go first,
 * then the slot boxes and the spill boxes from the highest id down, then
 * the header.
 *
 * @returns 0 when the list is gone; otherwise the boxes that may be left
 */
export function drop(app: uint64, name: string, maxBoxes: uint64): uint64 {
  const meta = metaName(name);
  const [length, found] = op.AppBox.length(app, meta);
  assert(found, "ERR:NEXIST");
  const fixed = op.AppBox.extract(app, meta, 0, HEADER_SIZE);
  if (op.getByte(fixed, 0) !== DROPPING) {
    op.AppBox.replace(app, meta, 0, uint(DROPPING, 1));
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

  // `slotHigh` is the progress: the ids from it on have no box left.
  while (slotHigh > 0 && left > 0) {
    const slotBox: uint64 = (slotHigh - 1) / slotsPerBox;
    const base: uint64 = slotBox * slotsPerBox;
    const box = slotsName(name, slotBox);
    const [, used] = op.AppBox.length(app, box);
    if (!used) {
      // A slot box that is not there counts as a box of the call: looking
      // for it takes a box reference all the same.
      slotHigh = base;
      left -= 1;
      continue;
    }
    const k: uint64 = op.btoi(op.AppBox.extract(app, box, 0, 2));
    let i: uint64 = slotHigh - base;
    if (i > k) i = k;
    const table = op.AppBox.extract(app, box, 2, 2 * i);
    while (i > 0 && left > 0) {
      // 32 entries without a spilled record are passed over in one step.
      if (i >= 32) {
        const entries = op.extract(table, 2 * i - 64, 64);
        if (entries.bitwiseAnd(SPILLS) === op.bzero(64)) {
          i -= 32;
          continue;
        }
      }
      i -= 1;
      if (op.extractUint16(table, 2 * i) >= LIVE + SPILLED) {
        op.AppBox.delete(app, spillName(name, base + i));
        left -= 1;
      }
    }
    if (i > 0) {
      slotHigh = base + i;
    } else if (left > 0) {
      op.AppBox.delete(app, box);
      left -= 1;
      slotHigh = base;
    } else {
      // The box itself is for the next call, which reads slot 0 again.
      slotHigh = base + 1;
    }
  }

  if (pageCount === 0 && slotHigh === 0 && left > 0) {
    op.AppBox.delete(app, meta);
    return 0;
  }
  op.AppBox.replace(app, meta, OFF_SLOT_HIGH, u32(slotHigh));
  op.AppBox.replace(app, meta, OFF_PAGE_COUNT, u16(pageCount));
  return pageCount + (slotHigh + slotsPerBox - 1) / slotsPerBox + 1;
}
