import {
  assert,
  Bytes,
  ensureBudget,
  op,
  OpUpFeeSource,
} from "@algorandfoundation/algorand-typescript";
import type { bytes, uint64 } from "@algorandfoundation/algorand-typescript";

/**
 * List engine: one library for every list layout, in the boxes of the
 * calling app.
 *
 * It is the engine of StoreKit's Crate contract, copied from
 * `packages/contracts/src/list/engine.algo.ts` of StoreKit as it is there:
 * the code below this comment is the same. The layouts of Superbox,
 * PackedList, the fixed slots of OrderedList and BlobStorage of this
 * repository are four choices of two numbers on its one box format. It
 * does not read the boxes that those four write, and it has no call that
 * reads: a record is read from its box.
 *
 * ```ts
 * import { create, insert, set } from "list-engine";
 *
 * create(Bytes("q_scores"), 2, 16, Bytes("(uint64,uint64)"));
 * insert(Bytes("q_scores"), 0, true, 0, ids, records);
 * set(Bytes("q_scores"), 0, 3, record);
 * ```
 *
 * A list is the box `<stem>.meta` and up to two parts:
 *
 * - a sequence: items of `w` bytes in page boxes `<stem>[id]`. The page
 *   directory, `page id u16 | items u16` for each page in order, is the end
 *   of the meta box;
 * - a slot store: records of `r` bytes in boxes `<stem>.slots[n]`. A box
 *   starts with a bitmap of its live slots, most significant bit first, and
 *   ends after its last live slot.
 *
 * The stem is the whole name of the list: the engine puts no prefix in
 * front, so a caller that wants one makes it part of the stem.
 *
 * The layouts are choices of `w` and `r`:
 *
 * | layout       | w            | r           |
 * | ------------ | ------------ | ----------- |
 * | blob         | 1            | 0           |
 * | dense list   | record size  | 0           |
 * | slot list    | 0            | record size |
 * | ordered list | id width     | record size |
 *
 * The meta box:
 *
 * | at | bytes | value                                      |
 * | -- | ----- | ------------------------------------------ |
 * | 0  | 1     | state: `01` live, `81` being dropped       |
 * | 1  | 2     | `w`                                        |
 * | 3  | 2     | `r`                                        |
 * | 5  | 2     | slots in one slot box                      |
 * | 7  | 4     | items of the sequence, or live slots       |
 * | 11 | 4     | slot ids ever used: the next unused id     |
 * | 15 | 2     | the next unused page id                    |
 * | 17 | 2     | pages                                      |
 * | 19 | 2     | where the page directory starts            |
 * | 21 |       | the ARC-4 type of a record, then the pages |
 *
 * The caller says where: which page, which offset, which slot id. The engine
 * checks what it is told and does the mutation; it never searches. So a call
 * cannot leave a page whose size differs from the directory, a count that
 * differs from the pages, a slot that is allocated twice or freed twice, or
 * an ordered list whose ids and records disagree. How full a page is kept
 * and which free id is used next is the choice of the caller.
 *
 * The size of every box follows from the items and the live slots alone, so
 * a reader computes the minimum balance of a list from its content.
 *
 * Unlike the other libraries of this repository, the functions buy the
 * opcode budget of their own loops, from the fee credit of the group.
 */

/** Largest page box and largest slot box, in bytes. */
const BOX: uint64 = 2048;
const OFF_W: uint64 = 1;
const OFF_R: uint64 = 3;
const OFF_PER_BOX: uint64 = 5;
const OFF_COUNT: uint64 = 7;
const OFF_HIGH: uint64 = 11;
const OFF_NEXT: uint64 = 15;
const OFF_PAGES: uint64 = 17;
const OFF_DIR: uint64 = 19;
const HEADER: uint64 = 21;

/*
 * Opcode budget. A call buys the opcodes that it needs beyond its own 700,
 * at checks along the way. A check asks for what the code up to the next
 * check can spend, and for the 17 opcodes that the next check takes to buy
 * more: a call that reaches a check with less than that fails, whatever
 * fee it pays.
 *
 * The figures are measured on LocalNet from execution traces. The name of a
 * box takes 19 opcodes more for each further digit of its number, and the
 * figures hold for the longest numbers: ten digits for a slot box, five
 * for a page.
 */
/** One splice of a page: 200 to 270 opcodes, and its two names. */
const BUDGET_SPLICE: uint64 = 500;
/** Before a run of slots: the name of its box, up to the check of the run. */
const BUDGET_HEAD: uint64 = 320;
/** A run of slots, what follows it, and each slot that it writes or frees. */
const BUDGET_RUN: uint64 = 260;
const BUDGET_PUT: uint64 = 45;
const BUDGET_FREE: uint64 = 50;
/** One free slot cut from the end of a box, and what follows the last. */
const BUDGET_CUT: uint64 = 140;
/** One page of a drop, and one slot box of a drop. */
const BUDGET_DROP_PAGE: uint64 = 240;
const BUDGET_DROP_SLOTS: uint64 = 340;

function u16(value: uint64): bytes {
  return op.extract(op.itob(value), 6, 2);
}

function decimal(value: uint64): bytes {
  const digit = op.extract(Bytes("0123456789"), value % 10, 1);
  return value < 10 ? digit : decimal(value / 10).concat(digit);
}

function pageName(stem: bytes, id: uint64): bytes {
  return stem.concat(Bytes("[")).concat(decimal(id)).concat(Bytes("]"));
}

function slotsName(stem: bytes, n: uint64): bytes {
  return stem.concat(Bytes(".slots[")).concat(decimal(n)).concat(Bytes("]"));
}

function read(meta: bytes, at: uint64, width: uint64): uint64 {
  return op.btoi(op.Box.extract(meta, at, width));
}

function write16(meta: bytes, at: uint64, value: uint64): void {
  op.Box.replace(meta, at, u16(value));
}

function write32(meta: bytes, at: uint64, value: uint64): void {
  assert(value < 4294967296, "ERR:FULL");
  op.Box.replace(meta, at, op.extract(op.itob(value), 4, 4));
}

/** The meta box of a live list. */
function open(stem: bytes): bytes {
  const meta = stem.concat(Bytes(".meta"));
  const [, found] = op.Box.length(meta);
  assert(found, "ERR:NEXIST");
  assert(op.Box.extract(meta, 0, 1) === Bytes.fromHex("01"), "ERR:NEXIST");
  return meta;
}

/**
 * Create the empty list `stem`. `w` is the item width of its sequence and
 * `r` the record size of its slot store; one of them may be 0. With both, an
 * item is a slot id of `w` bytes.
 */
export function create(
  stem: bytes,
  w: uint64,
  r: uint64,
  recordType: bytes,
): void {
  assert(w <= BOX && r < BOX && w + r > 0, "ERR:SIZE");
  assert(r === 0 || w <= 4, "ERR:SIZE");
  const perBox: uint64 = r === 0 ? 0 : 16384 / (8 * r + 1);
  const meta = stem.concat(Bytes(".meta"));
  // `box_create` fails on a box of another size before it can say so.
  const [, found] = op.Box.length(meta);
  assert(!found, "ERR:EXISTS");
  op.Box.create(meta, HEADER + recordType.length);
  op.Box.replace(
    meta,
    0,
    Bytes.fromHex("01")
      .concat(u16(w))
      .concat(u16(r))
      .concat(u16(perBox))
      .concat(op.bzero(12))
      .concat(u16(HEADER + recordType.length))
      .concat(recordType),
  );
}

/**
 * In page `page` of the directory, `cut` items at `offset` become `data`.
 * With `fresh`, a new empty page is first put at that place in the directory.
 * A page left empty is deleted. Returns the removed items.
 */
function splice(
  stem: bytes,
  meta: bytes,
  page: uint64,
  fresh: boolean,
  offset: uint64,
  cut: uint64,
  data: bytes,
): bytes {
  ensureBudget(BUDGET_SPLICE, OpUpFeeSource.GroupCredit);
  const w: uint64 = read(meta, OFF_W, 2);
  assert(w > 0 && data.length % w === 0, "ERR:DATALEN");
  let pages: uint64 = read(meta, OFF_PAGES, 2);
  const [metaLength] = op.Box.length(meta);
  const entryAt: uint64 = read(meta, OFF_DIR, 2) + 4 * page;
  let length: uint64 = metaLength;
  if (fresh) {
    assert(page <= pages, "ERR:OOB");
    const id: uint64 = read(meta, OFF_NEXT, 2);
    assert(id < 65535, "ERR:PAGEID");
    length += 4;
    op.Box.resize(meta, length);
    op.Box.splice(meta, entryAt, 0, u16(id).concat(Bytes.fromHex("0000")));
    write16(meta, OFF_NEXT, id + 1);
    assert(op.Box.create(pageName(stem, id), 0), "ERR:EXISTS");
    pages += 1;
  }
  assert(page < pages, "ERR:OOB");
  const entry = op.Box.extract(meta, entryAt, 4);
  const box = pageName(stem, op.extractUint16(entry, 0));
  const c: uint64 = op.extractUint16(entry, 2);
  assert(offset + cut <= c, "ERR:OOB");
  const next: uint64 = c - cut + data.length / w;
  assert(next * w <= BOX, "ERR:FULL");
  const removed = op.Box.extract(box, offset * w, cut * w);
  if (next === 0) {
    op.Box.delete(box);
    op.Box.splice(meta, entryAt, 4, Bytes());
    op.Box.resize(meta, length - 4);
    pages -= 1;
  } else {
    if (next > c) op.Box.resize(box, next * w);
    op.Box.splice(box, offset * w, cut * w, data);
    if (next < c) op.Box.resize(box, next * w);
    write16(meta, entryAt + 2, next);
  }
  write16(meta, OFF_PAGES, pages);
  write32(meta, OFF_COUNT, read(meta, OFF_COUNT, 4) + next - c);
  return removed;
}

/** The longest run that can start here: the smaller of the two. */
function longest(inBox: uint64, inCall: uint64): uint64 {
  return inBox < inCall ? inBox : inCall;
}

/**
 * Write records into free slots. `ids` are `width` bytes each. An id is a
 * free id below the next unused id, or the next unused id itself. Ids that
 * count up by one inside one slot box are a run and are written together.
 */
function put(
  stem: bytes,
  meta: bytes,
  ids: bytes,
  width: uint64,
  records: bytes,
): void {
  const r: uint64 = read(meta, OFF_R, 2);
  const perBox: uint64 = read(meta, OFF_PER_BOX, 2);
  const bitmap: uint64 = (perBox + 7) / 8;
  assert(
    ids.length % width === 0 && ids.length * r === records.length * width,
    "ERR:DATALEN",
  );
  let high: uint64 = read(meta, OFF_HIGH, 4);
  let at: uint64 = 0;
  let dataAt: uint64 = 0;
  while (at < ids.length) {
    ensureBudget(BUDGET_HEAD, OpUpFeeSource.GroupCredit);
    const id: uint64 = op.btoi(op.extract(ids, at, width));
    assert(id <= high, "ERR:SKIP");
    const index: uint64 = id % perBox;
    const box = slotsName(stem, id / perBox);
    const [size, found] = op.Box.length(box);
    ensureBudget(
      BUDGET_RUN +
        BUDGET_PUT * longest(perBox - index, (ids.length - at) / width),
      OpUpFeeSource.GroupCredit,
    );
    let flags = found ? op.Box.extract(box, 0, bitmap) : op.bzero(bitmap);
    let n: uint64 = 0;
    while (
      index + n < perBox &&
      at < ids.length &&
      op.btoi(op.extract(ids, at, width)) === id + n
    ) {
      assert(!op.getBit(flags, index + n), "ERR:INUSE");
      flags = op.setBit(flags, index + n, 1);
      n += 1;
      at += width;
    }
    if (id + n > high) high = id + n;
    const end: uint64 = bitmap + (index + n) * r;
    if (!found) op.Box.create(box, end);
    else if (size < end) op.Box.resize(box, end);
    op.Box.replace(box, 0, flags);
    op.Box.replace(box, end - n * r, op.extract(records, dataAt, n * r));
    dataAt += n * r;
  }
  write32(meta, OFF_HIGH, high);
}

/**
 * Free live slots. Ids that count up by one inside one slot box are a run
 * and are freed together. A box loses its trailing free slots; an empty box
 * goes.
 */
function free(stem: bytes, meta: bytes, ids: bytes, width: uint64): void {
  const r: uint64 = read(meta, OFF_R, 2);
  const perBox: uint64 = read(meta, OFF_PER_BOX, 2);
  const bitmap: uint64 = (perBox + 7) / 8;
  assert(ids.length % width === 0, "ERR:DATALEN");
  let at: uint64 = 0;
  while (at < ids.length) {
    ensureBudget(BUDGET_HEAD, OpUpFeeSource.GroupCredit);
    const id: uint64 = op.btoi(op.extract(ids, at, width));
    const index: uint64 = id % perBox;
    const box = slotsName(stem, id / perBox);
    const [size, found] = op.Box.length(box);
    assert(found, "ERR:DEAD");
    let slots: uint64 = (size - bitmap) / r;
    assert(index < slots, "ERR:DEAD");
    // The free slots at the end of the box are paid for one by one below.
    ensureBudget(
      BUDGET_RUN +
        BUDGET_FREE * longest(slots - index, (ids.length - at) / width),
      OpUpFeeSource.GroupCredit,
    );
    let flags = op.Box.extract(box, 0, bitmap);
    let n: uint64 = 0;
    while (
      index + n < slots &&
      at < ids.length &&
      op.btoi(op.extract(ids, at, width)) === id + n
    ) {
      assert(op.getBit(flags, index + n), "ERR:DEAD");
      flags = op.setBit(flags, index + n, 0);
      n += 1;
      at += width;
    }
    while (slots > 0 && !op.getBit(flags, slots - 1)) {
      ensureBudget(BUDGET_CUT, OpUpFeeSource.GroupCredit);
      slots -= 1;
    }
    if (slots === 0) {
      op.Box.delete(box);
    } else {
      op.Box.replace(box, 0, flags);
      op.Box.resize(box, bitmap + slots * r);
    }
  }
}

/** Bytes of a slot id in a call: the item width, or 4 without a sequence. */
function idWidth(meta: bytes): uint64 {
  const w: uint64 = read(meta, OFF_W, 2);
  return w === 0 ? 4 : w;
}

/**
 * Add items. Sequence only: `items` go into the page at `offset`. Slot store
 * only: `items` are slot ids and `records` their values. Both: the ids are
 * linked into the page and their records stored.
 */
export function insert(
  stem: bytes,
  page: uint64,
  fresh: boolean,
  offset: uint64,
  items: bytes,
  records: bytes,
): void {
  const meta = open(stem);
  const width = idWidth(meta);
  if (read(meta, OFF_R, 2) > 0) put(stem, meta, items, width, records);
  else assert(records.length === 0, "ERR:DATALEN");
  if (read(meta, OFF_W, 2) > 0)
    splice(stem, meta, page, fresh, offset, 0, items);
  else
    write32(meta, OFF_COUNT, read(meta, OFF_COUNT, 4) + items.length / width);
}

/**
 * Remove items. With a sequence: `n` items at `offset` of the page, and the
 * slots that they name are freed. Slot store only: the slots named by `ids`.
 */
export function remove(
  stem: bytes,
  page: uint64,
  offset: uint64,
  n: uint64,
  ids: bytes,
): void {
  const meta = open(stem);
  const width = idWidth(meta);
  const sequence: boolean = read(meta, OFF_W, 2) > 0;
  let gone = ids;
  if (sequence) {
    assert(ids.length === 0, "ERR:DATALEN");
    gone = splice(stem, meta, page, false, offset, n, Bytes());
  }
  if (read(meta, OFF_R, 2) > 0) free(stem, meta, gone, width);
  // Every id was live and is freed once: the count cannot go below zero.
  if (!sequence) {
    write32(meta, OFF_COUNT, read(meta, OFF_COUNT, 4) - ids.length / width);
  }
}

/**
 * Overwrite. With a slot store: the live slot `at` gets `data`. Sequence
 * only: the items at `at` of the page are replaced by `data`, same count.
 */
export function set(stem: bytes, page: uint64, at: uint64, data: bytes): void {
  const meta = open(stem);
  const r: uint64 = read(meta, OFF_R, 2);
  if (r === 0) {
    const w: uint64 = read(meta, OFF_W, 2);
    splice(stem, meta, page, false, at, data.length / w, data);
    return;
  }
  assert(data.length === r, "ERR:DATALEN");
  const perBox: uint64 = read(meta, OFF_PER_BOX, 2);
  const index: uint64 = at % perBox;
  const box = slotsName(stem, at / perBox);
  const [, found] = op.Box.length(box);
  assert(found, "ERR:DEAD");
  assert(op.getBit(op.Box.extract(box, index / 8, 1), index % 8), "ERR:DEAD");
  op.Box.replace(box, (perBox + 7) / 8 + index * r, data);
}

/**
 * Move `n` items to another place in the sequence. The target is named as
 * the directory is after the items are taken out. Splitting a page is a
 * move into a fresh page; merging two pages is a move of all of one.
 */
export function move(
  stem: bytes,
  fromPage: uint64,
  fromOffset: uint64,
  n: uint64,
  toPage: uint64,
  toFresh: boolean,
  toOffset: uint64,
): void {
  const meta = open(stem);
  const items = splice(stem, meta, fromPage, false, fromOffset, n, Bytes());
  splice(stem, meta, toPage, toFresh, toOffset, 0, items);
}

/**
 * Delete up to `maxBoxes` boxes of the list, the meta box last: the pages
 * from the end of the directory, then the slot boxes from the highest
 * number down, where a slot box that holds no live slot counts as one too.
 * Returns 1 while boxes are left, 0 when the list is gone. A list that is
 * being dropped accepts no other call.
 */
export function drop(stem: bytes, maxBoxes: uint64): uint64 {
  const meta = stem.concat(Bytes(".meta"));
  const [metaLength, found] = op.Box.length(meta);
  assert(found, "ERR:NEXIST");
  op.Box.replace(meta, 0, Bytes.fromHex("81"));
  const perBox: uint64 = read(meta, OFF_PER_BOX, 2);
  let pages: uint64 = read(meta, OFF_PAGES, 2);
  let high: uint64 = read(meta, OFF_HIGH, 4);
  let length: uint64 = metaLength;
  let left: uint64 = maxBoxes;
  while (pages > 0 && left > 0) {
    ensureBudget(BUDGET_DROP_PAGE, OpUpFeeSource.GroupCredit);
    length -= 4;
    op.Box.delete(pageName(stem, read(meta, length, 2)));
    pages -= 1;
    left -= 1;
  }
  op.Box.resize(meta, length);
  while (high > 0 && left > 0) {
    ensureBudget(BUDGET_DROP_SLOTS, OpUpFeeSource.GroupCredit);
    const n: uint64 = (high - 1) / perBox;
    op.Box.delete(slotsName(stem, n));
    high = n * perBox;
    left -= 1;
  }
  if (pages + high === 0 && left > 0) {
    op.Box.delete(meta);
    return 0;
  }
  write16(meta, OFF_PAGES, pages);
  write32(meta, OFF_HIGH, high);
  return 1;
}
