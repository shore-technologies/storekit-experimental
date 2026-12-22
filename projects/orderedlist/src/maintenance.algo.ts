import {
  assert,
  Bytes,
  err,
  op,
} from "@algorandfoundation/algorand-typescript";
import type { bytes, uint64 } from "@algorandfoundation/algorand-typescript";
import {
  CHUNK,
  FIXED_LAYOUT,
  metaName,
  OFF_NEXT_PAGE_ID,
  OFF_PAGE_COUNT,
  OFF_SLOT_HIGH,
  orderName,
  spillName,
  u16,
  u32,
  VARIABLE_LAYOUT,
} from "./order.algo";
import { LIVE, SPILLED, shift, slot, slotsName } from "./core.algo";
import { readHeader } from "./order.algo";

/**
 * The maintenance of an OrderedList: work that no write needs, and that a
 * janitor app does for the app that owns the list.
 *
 * Every function takes the id of the owner. An app other than the owner
 * can read and write the boxes only when it has the same creator and the
 * owner has switched its family box access on. Each call leaves a valid list, so a
 * job may stop after any call, and the owner may write between two calls.
 * No function changes the id or the bytes of a record.
 */

/**
 * The index in the directory of the page with id `pageId`. `not` is false
 * for the first entry with this id, and true for the first entry whose id is
 * not its own index. Returns the number of pages when there is none.
 */
function find(
  app: uint64,
  meta: bytes,
  dirOffset: uint64,
  metaLength: uint64,
  pageId: uint64,
  not: boolean,
): uint64 {
  let index: uint64 = 0;
  let at: uint64 = dirOffset;
  while (at < metaLength) {
    let length: uint64 = metaLength - at;
    if (length > CHUNK) length = CHUNK;
    const entries = op.AppBox.extract(app, meta, at, length);
    let i: uint64 = 0;
    while (i < length) {
      const id: uint64 = op.extractUint16(entries, i);
      if (not ? id !== index : id === pageId) return index;
      index += 1;
      i += 4;
    }
    at += length;
  }
  return index;
}

/**
 * Packs the order index, `maxPages` pages in a call and one at least, from
 * the page at index `fromPage` of the directory on. A page gives its first
 * ids to the page before it, until that one holds `pageFill` ids; a page
 * that has given all its ids is deleted. The page then takes its index in
 * the directory as its id, so that the ids of the pages start from 0 again.
 * A page that holds more than `pageFill` ids is left as it is: the insert
 * that fills it splits it.
 *
 * Start with `fromPage` 0 and call again with the index that it returns.
 *
 * @returns the index to go on from, or 0 when the order is packed
 */
export function compactOrder(
  app: uint64,
  name: string,
  fromPage: uint64,
  maxPages: uint64,
): uint64 {
  const h = readHeader(app, name);
  const meta = metaName(name);
  const w: uint64 = h.idWidth;
  let pageCount: uint64 = h.pageCount;
  let metaLength: uint64 = h.metaLength;
  let i: uint64 = fromPage;
  let left: uint64 = maxPages > 0 ? maxPages : 1;

  while (left > 0 || i >= pageCount) {
    if (i >= pageCount) {
      // The end of the directory. The owner may have written between two
      // calls, so the ids are looked over before the job is called done.
      const k = find(app, meta, h.dirOffset, metaLength, 0, true);
      if (k === pageCount) {
        op.AppBox.replace(app, meta, OFF_NEXT_PAGE_ID, u16(pageCount));
        return 0;
      }
      i = k;
      // 0 means done: the page at index 0 is handled in this call.
      if (left === 0 && k === 0) left = 1;
    }
    if (left === 0) return i;
    left -= 1;

    const at: uint64 = h.dirOffset + 4 * i;
    const entry = op.AppBox.extract(app, meta, at, 4);
    const pageId: uint64 = op.extractUint16(entry, 0);
    let c: uint64 = op.extractUint16(entry, 2);
    const page = orderName(name, pageId);

    if (i > 0) {
      const before = op.AppBox.extract(app, meta, at - 4, 4);
      const held: uint64 = op.extractUint16(before, 2);
      if (held < h.pageFill) {
        let take: uint64 = h.pageFill - held;
        if (take > c) take = c;
        const into = orderName(name, op.extractUint16(before, 0));
        const ids = op.AppBox.extract(app, page, 0, take * w);
        op.AppBox.resize(app, into, (held + take) * w);
        op.AppBox.replace(app, into, held * w, ids);
        op.AppBox.replace(app, meta, at - 2, u16(held + take));
        if (take === c) {
          op.AppBox.delete(app, page);
          op.AppBox.splice(app, meta, at, 4, Bytes());
          metaLength -= 4;
          op.AppBox.resize(app, meta, metaLength);
          pageCount -= 1;
          op.AppBox.replace(app, meta, OFF_PAGE_COUNT, u16(pageCount));
          // The page after it is at index `i` now.
          continue;
        }
        op.AppBox.splice(app, page, 0, take * w, Bytes());
        c -= take;
        op.AppBox.resize(app, page, c * w);
        op.AppBox.replace(app, meta, at + 2, u16(c));
      }
    }

    if (pageId !== i) {
      const target = orderName(name, i);
      const ids = op.AppBox.extract(app, page, 0, c * w);
      const [, taken] = op.AppBox.length(app, target);
      if (taken) {
        // Another page has the id: the two pages swap their boxes.
        const j = find(app, meta, h.dirOffset, metaLength, i, false);
        if (j === pageCount) err("ERR:ORDER");
        const [size] = op.AppBox.length(app, target);
        const other = op.AppBox.extract(app, target, 0, size);
        op.AppBox.resize(app, page, other.length);
        op.AppBox.replace(app, page, 0, other);
        op.AppBox.resize(app, target, ids.length);
        op.AppBox.replace(app, target, 0, ids);
        op.AppBox.replace(app, meta, h.dirOffset + 4 * j, u16(pageId));
      } else {
        op.AppBox.put(app, target, ids);
        op.AppBox.delete(app, page);
      }
      op.AppBox.replace(app, meta, at, u16(i));
    }
    i += 1;
  }
  return i;
}

/**
 * Lowers `slotHigh` past the slot boxes at the end that no longer exist, so
 * that fresh ids fill the real end of the slot store again. A call passes
 * `maxBoxes` missing slot boxes at most.
 *
 * @returns the new `slotHigh`
 */
export function trimSlots(app: uint64, name: string, maxBoxes: uint64): uint64 {
  const h = readHeader(app, name);
  assert(
    h.layout === VARIABLE_LAYOUT || h.layout === FIXED_LAYOUT,
    "ERR:LAYOUT",
  );
  let slotHigh: uint64 = h.slotHigh;
  let left: uint64 = maxBoxes;
  while (slotHigh > 0 && left > 0) {
    const slotBox: uint64 = (slotHigh - 1) / h.slotsPerBox;
    const box = slotsName(name, slotBox);
    const [, found] = op.AppBox.length(app, box);
    if (found) {
      let slots: uint64 = 0;
      if (h.layout === VARIABLE_LAYOUT) {
        // The last slot of a slot box is live: fresh ids start after it.
        slots = op.btoi(op.AppBox.extract(app, box, 0, 2));
      } else {
        const [size] = op.AppBox.length(app, box);
        const bitmapSize: uint64 = (h.slotsPerBox + 7) / 8;
        assert(size >= bitmapSize, "ERR:SLOTS");
        assert((size - bitmapSize) % h.recordSize === 0, "ERR:SLOTS");
        slots = (size - bitmapSize) / h.recordSize;
      }
      slotHigh = slotBox * h.slotsPerBox + slots;
      break;
    }
    slotHigh = slotBox * h.slotsPerBox;
    left -= 1;
  }
  if (slotHigh !== h.slotHigh) {
    op.AppBox.replace(app, metaName(name), OFF_SLOT_HIGH, u32(slotHigh));
  }
  return slotHigh;
}

/**
 * Brings the record of a spilled id back into its slot box, when the box
 * stays within its fill target with it, and deletes the spill box.
 *
 * @returns whether the record moved: false when it is not spilled or does not fit
 */
export function unspill(app: uint64, name: string, id: uint64): boolean {
  const h = readHeader(app, name);
  assert(h.layout === VARIABLE_LAYOUT, "ERR:LAYOUT");
  const box = slotsName(name, id / h.slotsPerBox);
  const index: uint64 = id % h.slotsPerBox;
  const [size, found] = op.AppBox.length(app, box);
  assert(found, "ERR:DEAD");
  const [k, start, entry] = slot(app, box, index);
  assert(entry >= LIVE, "ERR:DEAD");
  if ((entry & SPILLED) === 0) return false;

  const spill = spillName(name, id);
  const [length, spilled] = op.AppBox.length(app, spill);
  assert(spilled, "ERR:SPILL");
  if (size + length > h.slotFill) return false;

  if (length > 0) {
    const record = op.AppBox.extract(app, spill, 0, length);
    op.AppBox.resize(app, box, size + length);
    op.AppBox.splice(app, box, 2 + 2 * k + start, 0, record);
  }
  op.AppBox.replace(app, box, 2 + 2 * index, u16(LIVE + start + length));
  shift(app, box, index + 1, k, length, true);
  op.AppBox.delete(app, spill);
  return true;
}
