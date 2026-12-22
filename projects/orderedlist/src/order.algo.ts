import {
  assert,
  Bytes,
  err,
  op,
} from "@algorandfoundation/algorand-typescript";
import type { bytes, uint64 } from "@algorandfoundation/algorand-typescript";

/**
 * The header and order index shared by both OrderedList slot layouts.
 *
 * Every function takes the id of the app that owns the boxes and reaches
 * them with the `app_box_*` opcodes (AVM 13), so a host passes its own id and
 * a janitor app of the same creator passes the id of the host.
 */

const PREFIX = "q_";
export const VARIABLE_LAYOUT: uint64 = 1;
export const FIXED_LAYOUT: uint64 = 2;
export const DROPPING: uint64 = 0x80;
export const HEADER_SIZE: uint64 = 24;
const OFF_COUNT: uint64 = 10;
export const OFF_SLOT_HIGH: uint64 = 14;
export const OFF_NEXT_PAGE_ID: uint64 = 18;
export const OFF_PAGE_COUNT: uint64 = 20;

/** One box reference covers a box of this size. */
export const BOX_SIZE: uint64 = 2048;
/** The most directory bytes that one read loads. */
export const CHUNK: uint64 = 4096;
const SLOT_FILL: uint64 = 1536;
const MAX_RECORD: uint64 = 4094;

/** The fixed fields of `q_<name>.meta`, and the length of the box. */
export type Header = {
  /** 1 for variable-size slots, 2 for fixed-size slots. */
  layout: uint64;
  /** Bytes of a record id in an order page: 2 or 4. */
  idWidth: uint64;
  /** Ids of one slot box: the slot box of `id` is `id / slotsPerBox`. */
  slotsPerBox: uint64;
  /** Variable layout fill target, or the fixed layout record size. */
  slotFill: uint64;
  /** The fixed layout record size; equal to `slotFill` for compatibility. */
  recordSize: uint64;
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
  if (!found) return false;
  readHeader(app, name);
  return true;
}

/** Writes a header for either slot layout. */
export function createHeader(
  app: uint64,
  name: string,
  layout: uint64,
  idWidth: uint64,
  slotsPerBox: uint64,
  slotFill: uint64,
  recordType: string,
): void {
  const meta = metaName(name);
  const [, found] = op.AppBox.length(app, meta);
  assert(!found, "ERR:EXISTS");
  assert(idWidth === 2 || idWidth === 4, "ERR:IDWIDTH");
  assert(layout === VARIABLE_LAYOUT || layout === FIXED_LAYOUT, "ERR:LAYOUT");

  const pageCap: uint64 = BOX_SIZE / idWidth;
  const pageFill: uint64 = (pageCap * 3) / 4;
  const type = Bytes(recordType);
  op.AppBox.put(
    app,
    meta,
    uint(layout, 1)
      .concat(uint(idWidth, 1))
      .concat(u16(slotsPerBox))
      .concat(u16(slotFill))
      .concat(u16(pageCap))
      .concat(u16(pageFill))
      .concat(op.bzero(12))
      .concat(u16(HEADER_SIZE + type.length))
      .concat(type),
  );
}

/** Creates an empty variable-size list. */
export function create(
  app: uint64,
  name: string,
  sizeHint: uint64,
  idWidth: uint64,
  recordType: string,
): void {
  assert(sizeHint <= MAX_RECORD, "ERR:SIZE");
  let slotsPerBox: uint64 = (SLOT_FILL - 2) / (sizeHint + 2);
  if (slotsPerBox === 0) slotsPerBox = 1;
  createHeader(
    app,
    name,
    VARIABLE_LAYOUT,
    idWidth,
    slotsPerBox,
    SLOT_FILL,
    recordType,
  );
}

export function readHeader(app: uint64, name: string): Header {
  const meta = metaName(name);
  const [metaLength, found] = op.AppBox.length(app, meta);
  assert(found, "ERR:NEXIST");
  const fixed = op.AppBox.extract(app, meta, 0, HEADER_SIZE);
  const layout: uint64 = op.getByte(fixed, 0);
  assert(layout === VARIABLE_LAYOUT || layout === FIXED_LAYOUT, "ERR:NEXIST");
  const slotFill: uint64 = op.extractUint16(fixed, 4);
  return {
    layout,
    idWidth: op.getByte(fixed, 1),
    slotsPerBox: op.extractUint16(fixed, 2),
    slotFill,
    recordSize: slotFill,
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
export function orderAppend(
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
export function orderInsert(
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
export function orderRemove(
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
