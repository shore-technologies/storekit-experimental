/**
 * The boxes of an OrderedList, read off chain: their names, the encoding of a
 * run of records, a reader that checks the boxes of a list against each
 * other, and the boxes that a call touches.
 *
 * @module ordered-list/layout
 */
import type { Algodv2 } from "algosdk";

/** The prefix of every box of an OrderedList. */
export const PREFIX = "q_";
/** The largest record: with its two length bytes it is one AVM value. */
export const MAX_RECORD = 4094;
/** The largest order page and slot box: one box reference covers it. */
export const BOX_SIZE = 2048;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** `q_<name>.meta`: the header, the record type and the page directory. */
export const metaBoxName = (name: string) =>
  encoder.encode(`${PREFIX}${name}.meta`);
/** `q_<name>.order[<pageId>]`: an order page. */
export const orderBoxName = (name: string, pageId: number) =>
  encoder.encode(`${PREFIX}${name}.order[${pageId}]`);
/** `q_<name>.slots[<slotBox>]`: a slot box. */
export const slotsBoxName = (name: string, slotBox: number) =>
  encoder.encode(`${PREFIX}${name}.slots[${slotBox}]`);
/** `q_<name>.spill[<id>]`: the record of `id` when its slot box has no room. */
export const spillBoxName = (name: string, id: number) =>
  encoder.encode(`${PREFIX}${name}.spill[${id}]`);

/** A run of records as a call takes it: a 2-byte length before each record. */
export function encodeRun(records: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(
    records.reduce((n, record) => n + 2 + record.length, 0),
  );
  let at = 0;
  for (const record of records) {
    if (record.length > MAX_RECORD) {
      throw new RangeError(
        `A record is at most ${MAX_RECORD} bytes, not ${record.length}`,
      );
    }
    out[at] = record.length >> 8;
    out[at + 1] = record.length & 0xff;
    out.set(record, at + 2);
    at += 2 + record.length;
  }
  return out;
}

/** The ids that a call returns or an order page holds, `idWidth` bytes each. */
export function decodeIds(ids: Uint8Array, idWidth: number): number[] {
  if (ids.length % idWidth !== 0) {
    throw new RangeError(
      `${ids.length} bytes are not ids of ${idWidth} bytes each`,
    );
  }
  const view = new DataView(ids.buffer, ids.byteOffset, ids.byteLength);
  const out: number[] = [];
  for (let at = 0; at < ids.length; at += idWidth) {
    out.push(idWidth === 2 ? view.getUint16(at) : view.getUint32(at));
  }
  return out;
}

/** Ids as a call takes them in `reuse`, `idWidth` bytes each. */
export function encodeIds(ids: readonly number[], idWidth: number): Uint8Array {
  const out = new Uint8Array(ids.length * idWidth);
  const view = new DataView(out.buffer);
  ids.forEach((id, i) => {
    if (idWidth === 2) view.setUint16(i * 2, id);
    else view.setUint32(i * 4, id);
  });
  return out;
}

/** `q_<name>.meta`, decoded. */
export interface ListHeader {
  layout: 1 | 2;
  dropping: boolean;
  /** Bytes of an id in an order page: 2 or 4. */
  idWidth: number;
  /** Ids of one slot box: the slot box of `id` is `floor(id / slotsPerBox)`. */
  slotsPerBox: number;
  /** The size that an append fills a slot box to. */
  slotFill: number;
  /** The fixed record size, present for the fixed-size slot layout. */
  recordSize?: number;
  /** The most ids of one order page. */
  pageCap: number;
  /** The ids that an append fills an order page to. */
  pageFill: number;
  /** Live records. */
  count: number;
  /** The first id above every live id. */
  slotHigh: number;
  nextPageId: number;
  pageCount: number;
  dirOffset: number;
  recordType: string;
  /** The page directory: the order pages in order, and the ids of each. */
  pages: Array<{ pageId: number; count: number }>;
}

export function decodeHeader(box: Uint8Array): ListHeader {
  const view = new DataView(box.buffer, box.byteOffset, box.byteLength);
  const marker = view.getUint8(0);
  const layout = (marker & 0x7f) as 1 | 2;
  const dirOffset = view.getUint16(22);
  const slotFill = view.getUint16(4);
  const pages: ListHeader["pages"] = [];
  for (let at = dirOffset; at + 4 <= box.length; at += 4) {
    pages.push({ pageId: view.getUint16(at), count: view.getUint16(at + 2) });
  }
  return {
    layout,
    dropping: (marker & 0x80) !== 0,
    idWidth: view.getUint8(1),
    slotsPerBox: view.getUint16(2),
    slotFill,
    ...(layout === 2 ? { recordSize: slotFill } : {}),
    pageCap: view.getUint16(6),
    pageFill: view.getUint16(8),
    count: view.getUint32(10),
    slotHigh: view.getUint32(14),
    nextPageId: view.getUint16(18),
    pageCount: view.getUint16(20),
    dirOffset,
    recordType: decoder.decode(box.subarray(24, dirOffset)),
    pages,
  };
}

/** One entry of the table of a slot box. */
export interface Slot {
  live: boolean;
  /** The record is in `q_<name>.spill[<id>]`, not in the slot box. */
  spilled: boolean;
  /** The bytes of the record that the slot box holds. */
  bytes: Uint8Array;
}

/** The table of a slot box, with the bytes of each slot. */
export function decodeSlotBox(box: Uint8Array): Slot[] {
  const view = new DataView(box.buffer, box.byteOffset, box.byteLength);
  const k = view.getUint16(0);
  const data = 2 + 2 * k;
  const slots: Slot[] = [];
  let start = 0;
  for (let i = 0; i < k; i++) {
    const entry = view.getUint16(2 + 2 * i);
    const end = entry & 0x3fff;
    if (end < start) {
      throw new Error(`Slot ${i} ends at ${end}, before it starts at ${start}`);
    }
    slots.push({
      live: (entry & 0x8000) !== 0,
      spilled: (entry & 0x4000) !== 0,
      bytes: box.subarray(data + start, data + end),
    });
    start = end;
  }
  if (data + start !== box.length) {
    throw new Error(
      `A slot box of ${box.length} bytes has a table for ${data + start}`,
    );
  }
  return slots;
}

/** The occupancy bitmap and fixed-size records of one slot box. */
export function decodeFixedSlotBox(
  box: Uint8Array,
  header: ListHeader,
): Slot[] {
  if (header.layout !== 2 || !header.recordSize) {
    throw new Error("FixedOrderedList: expected a fixed-size header");
  }
  const bitmapSize = Math.ceil(header.slotsPerBox / 8);
  if (box.length < bitmapSize) {
    throw new Error(
      `A fixed slot box is shorter than its ${bitmapSize}-byte bitmap`,
    );
  }
  const recordBytes = box.length - bitmapSize;
  if (recordBytes % header.recordSize !== 0) {
    throw new Error(
      `A fixed slot box has ${recordBytes} record bytes, not a multiple of ${header.recordSize}`,
    );
  }
  const count = recordBytes / header.recordSize;
  if (count === 0 || count > header.slotsPerBox) {
    throw new Error(`A fixed slot box has ${count} records`);
  }

  const slots: Slot[] = [];
  for (let i = 0; i < count; i++) {
    const live = (box[Math.floor(i / 8)] & (0x80 >> (i % 8))) !== 0;
    const start = bitmapSize + i * header.recordSize;
    slots.push({
      live,
      spilled: false,
      bytes: box.subarray(start, start + header.recordSize),
    });
  }
  if (!slots[slots.length - 1].live) {
    throw new Error("A fixed slot box ends with a free slot");
  }
  for (let i = count; i < header.slotsPerBox; i++) {
    if ((box[Math.floor(i / 8)] & (0x80 >> (i % 8))) !== 0) {
      throw new Error(
        `A fixed slot box has a live bit past its last record at ${i}`,
      );
    }
  }
  return slots;
}

/** A list as its boxes hold it. */
export interface ListState {
  header: ListHeader;
  /** The ids of the records, in the order of the list. */
  order: number[];
  /** The record of every live id. */
  records: Map<number, Uint8Array>;
  /** The live ids whose record is in a spill box. */
  spilled: Set<number>;
  /** The slot boxes: the entries of the table of each, and its size. */
  slotBoxes: Map<number, { slots: number; size: number }>;
  /** The names of the boxes of the list. */
  boxes: string[];
}

const fail = (message: string): never => {
  throw new Error(`OrderedList: ${message}`);
};

/** The names of the boxes of an app that start with `prefix`. */
export async function boxNames(
  algod: Algodv2,
  appId: bigint | number,
  prefix = "",
): Promise<string[]> {
  const { boxes } = await algod.getApplicationBoxes(appId).do();
  return boxes
    .map((box) => decoder.decode(box.name))
    .filter((box) => box.startsWith(prefix))
    .sort();
}

/**
 * Reads the list `name` of an app from its boxes, and checks them against
 * each other: the directory against the order pages, the tables of the slot
 * boxes against their sizes, the order against the live ids, and that the
 * app has no box of the list that the header does not account for.
 *
 * @returns `undefined` when the app has no list of this name
 */
export async function readList(
  algod: Algodv2,
  appId: bigint | number,
  name: string,
): Promise<ListState | undefined> {
  const boxes = await boxNames(algod, appId, `${PREFIX}${name}.`);
  const read = async (box: string) =>
    (await algod.getApplicationBoxByName(appId, encoder.encode(box)).do())
      .value;
  const meta = `${PREFIX}${name}.meta`;
  if (!boxes.includes(meta)) {
    if (boxes.length > 0) fail(`boxes without a header: ${boxes.join(", ")}`);
    return undefined;
  }
  const values = new Map<string, Uint8Array>();
  for (let at = 0; at < boxes.length; at += 32) {
    const batch = boxes.slice(at, at + 32);
    const read32 = await Promise.all(batch.map(read));
    batch.forEach((box, i) => values.set(box, read32[i]));
  }
  const take = (box: string) => {
    const value = values.get(box) ?? fail(`${box} is missing`);
    values.delete(box);
    return value;
  };

  const metaBox = take(meta);
  const header = decodeHeader(metaBox);
  if ((header.layout !== 1 && header.layout !== 2) || header.dropping) {
    fail(`layout ${header.layout} is not an active list`);
  }
  if (metaBox.length !== header.dirOffset + 4 * header.pageCount) {
    fail(`a directory of ${header.pageCount} pages in ${metaBox.length} bytes`);
  }

  const order: number[] = [];
  for (const { pageId, count } of header.pages) {
    const page = take(decoder.decode(orderBoxName(name, pageId)));
    if (count === 0 || count > header.pageCap) {
      fail(`order page ${pageId} has ${count} ids`);
    }
    if (page.length !== count * header.idWidth) {
      fail(`order page ${pageId} is ${page.length} bytes for ${count} ids`);
    }
    if (pageId >= header.nextPageId) fail(`order page ${pageId} is not issued`);
    order.push(...decodeIds(page, header.idWidth));
  }
  if (order.length !== header.count) {
    fail(`${order.length} ids in order, a count of ${header.count}`);
  }

  const records = new Map<number, Uint8Array>();
  const spilled = new Set<number>();
  const slotBoxes: ListState["slotBoxes"] = new Map();
  const slotBoxNames = [...values.keys()].filter((box) =>
    box.startsWith(`${PREFIX}${name}.slots[`),
  );
  for (const box of slotBoxNames) {
    const n = Number(box.slice(box.indexOf("[") + 1, -1));
    const value = take(box);
    if (value.length > BOX_SIZE) fail(`${box} is ${value.length} bytes`);
    const slots =
      header.layout === 1
        ? decodeSlotBox(value)
        : decodeFixedSlotBox(value, header);
    slotBoxes.set(n, { slots: slots.length, size: value.length });
    if (slots.length === 0 || slots.length > header.slotsPerBox) {
      fail(`${box} has ${slots.length} slots`);
    }
    if (!slots[slots.length - 1].live) fail(`${box} ends with a free slot`);
    slots.forEach((slot, i) => {
      const id = n * header.slotsPerBox + i;
      if (!slot.live) {
        if (header.layout === 1 && (slot.spilled || slot.bytes.length > 0)) {
          fail(`free id ${id} holds bytes`);
        }
        return;
      }
      if (id >= header.slotHigh) {
        fail(`id ${id} is live above slotHigh ${header.slotHigh}`);
      }
      if (header.layout === 2 || !slot.spilled) {
        records.set(id, slot.bytes);
        return;
      }
      if (slot.bytes.length > 0) fail(`spilled id ${id} holds bytes`);
      spilled.add(id);
      records.set(id, take(decoder.decode(spillBoxName(name, id))));
    });
  }
  if (values.size > 0) {
    fail(`boxes that the list does not use: ${[...values.keys()].join(", ")}`);
  }

  if (new Set(order).size !== order.length) fail("an id is in order twice");
  if (records.size !== order.length) {
    fail(`${records.size} live ids, ${order.length} ids in order`);
  }
  for (const id of order) {
    if (!records.has(id)) fail(`id ${id} is in order and not live`);
  }
  return { header, order, records, spilled, slotBoxes, boxes };
}

/** A call of the library, as far as the boxes that it touches depend on it. */
export type Call =
  | { op: "get"; id: number }
  /** `length` is the length of the new record. */
  | { op: "set"; id: number; length: number }
  | { op: "idAt" | "getAt"; pos: number }
  /** `lengths` are the lengths of the records; `reuse` the ids to reuse. */
  | { op: "insert"; pos: number; lengths: number[]; reuse?: number[] }
  | { op: "remove"; pos: number; n: number }
  | { op: "move"; from: number; to: number; n: number };

/** The boxes that a call touches. */
export interface Touched {
  /** The names of the boxes, the header first. */
  boxes: string[];
  /**
   * The box references that the group of the call needs. A reference buys
   * 2,048 bytes of box I/O, so a box larger than that needs more than one.
   */
  references: number;
}

type Page = { pageId: number; count: number };

function locate(pages: readonly Page[], pos: number): [number, number] {
  let rest = pos;
  for (let index = 0; index < pages.length; index++) {
    if (rest < pages[index].count) return [index, rest];
    rest -= pages[index].count;
  }
  throw new RangeError(`Position ${pos} is past the end of the list`);
}

/**
 * The boxes that a call touches, from the state of the list before the
 * call. A call by id (`get`, `set`) touches the header, the slot box of the
 * id and at most its spill box, and all three names follow from the id and
 * the header. A call by position also depends on the page directory and on
 * the ids at the positions, which the state holds.
 */
export function touched(name: string, state: ListState, call: Call): Touched {
  const h = state.header;
  const boxes = new Set<string>([`${PREFIX}${name}.meta`]);
  // The header grows by 4 bytes for each new page.
  let references = Math.ceil((h.dirOffset + 4 * h.pageCount + 64) / BOX_SIZE);
  const add = (box: string, size = 0) => {
    if (boxes.has(box)) return;
    boxes.add(box);
    references += Math.max(1, Math.ceil(size / BOX_SIZE));
  };
  const page = (pageId: number) => add(`${PREFIX}${name}.order[${pageId}]`);
  const slots = (id: number) =>
    add(`${PREFIX}${name}.slots[${Math.floor(id / h.slotsPerBox)}]`);
  const spill = (id: number, size: number) =>
    add(`${PREFIX}${name}.spill[${id}]`, size);
  const record = (id: number) => {
    slots(id);
    if (state.spilled.has(id)) spill(id, state.records.get(id)!.length);
  };

  /** Mirrors `orderRemove`: the pages after the `n` ids from `pos` leave. */
  const removeIds = (pos: number, n: number): Page[] => {
    const pages = h.pages.map((p) => ({ ...p }));
    if (n === 0) return pages;
    const [index, first] = locate(pages, pos);
    let at = index;
    let rest = first;
    let left = n;
    while (left > 0) {
      const p = pages[at];
      const take = Math.min(p.count - rest, left);
      page(p.pageId);
      if (take === p.count) pages.splice(at, 1);
      else {
        p.count -= take;
        at += 1;
      }
      rest = 0;
      left -= take;
    }
    const pair = index + 1 >= pages.length && index > 0 ? index - 1 : index;
    if (index < pages.length && pair + 1 < pages.length) {
      const [a, b] = [pages[pair], pages[pair + 1]];
      if (a.count + b.count <= h.pageFill) {
        page(a.pageId);
        page(b.pageId);
        a.count += b.count;
        pages.splice(pair + 1, 1);
      }
    }
    return pages;
  };

  /** Mirrors `orderInsert`: `n` ids go in before `pos`. */
  const insertIds = (pages: readonly Page[], pos: number, n: number) => {
    if (n === 0) return;
    const count = pages.reduce((sum, p) => sum + p.count, 0);
    let nextPageId = h.nextPageId;
    if (pos === count) {
      let at = 0;
      const last = pages[pages.length - 1];
      if (last && last.count < h.pageFill) {
        page(last.pageId);
        at = Math.min(h.pageFill - last.count, n);
      }
      for (; at < n; at += h.pageFill) page(nextPageId++);
      return;
    }
    const p = pages[locate(pages, pos)[0]];
    page(p.pageId);
    if (p.count + n > h.pageCap) {
      const parts = Math.ceil((p.count + n) / h.pageFill);
      for (let i = 1; i < parts; i++) page(nextPageId++);
    }
  };

  switch (call.op) {
    case "get":
      record(call.id);
      break;
    case "set": {
      slots(call.id);
      if (h.layout === 2) break;
      const box = state.slotBoxes.get(Math.floor(call.id / h.slotsPerBox));
      const old = state.records.get(call.id)?.length ?? 0;
      if (state.spilled.has(call.id)) {
        spill(call.id, Math.max(old, call.length));
      } else if (box && box.size + call.length - old > BOX_SIZE) {
        // The slot box has no room for the new record: it spills.
        spill(call.id, call.length);
      }
      break;
    }
    case "idAt":
    case "getAt":
      page(h.pages[locate(h.pages, call.pos)[0]].pageId);
      if (call.op === "getAt") record(state.order[call.pos]);
      break;
    case "insert": {
      const reuse = call.reuse ?? [];
      if (h.layout === 2) {
        let slotHigh = h.slotHigh;
        for (const id of reuse) {
          slots(id);
          slotHigh = Math.max(slotHigh, id + 1);
        }
        const fresh = call.lengths.length - reuse.length;
        for (let id = slotHigh; id < slotHigh + fresh; id++) slots(id);
        insertIds(h.pages, call.pos, call.lengths.length);
        break;
      }
      const sizes = new Map(
        [...state.slotBoxes].map(([n, box]) => [n, { ...box }]),
      );
      let slotHigh = h.slotHigh;
      reuse.forEach((id, i) => {
        const length = call.lengths[i];
        const n = Math.floor(id / h.slotsPerBox);
        const index = id % h.slotsPerBox;
        const box = sizes.get(n);
        slots(id);
        if (box && index < box.slots) {
          if (box.size + length <= BOX_SIZE) box.size += length;
          else spill(id, length);
        } else {
          const base = (box?.size ?? 2) + 2 * (index - (box?.slots ?? 0)) + 2;
          const inline = base + length <= BOX_SIZE;
          if (!inline) spill(id, length);
          sizes.set(n, {
            slots: index + 1,
            size: base + (inline ? length : 0),
          });
        }
        slotHigh = Math.max(slotHigh, id + 1);
      });

      // Mirrors `allocate`: fresh ids from `slotHigh` on.
      let id = slotHigh;
      let n = Math.floor(id / h.slotsPerBox);
      slots(id);
      let k = sizes.get(n)?.slots ?? 0;
      let body = (sizes.get(n)?.size ?? 2) - 2 - 2 * k;
      let pending = 0;
      let data = 0;
      for (const length of call.lengths.slice(reuse.length)) {
        const spills = length + 4 > BOX_SIZE;
        const inline = spills ? 0 : length;
        const entries = k + pending;
        if (
          entries >= h.slotsPerBox ||
          (entries > 0 && 2 * entries + 4 + body + data + inline > h.slotFill)
        ) {
          n += 1;
          id = n * h.slotsPerBox;
          slots(id);
          k = 0;
          body = 0;
          pending = 0;
          data = 0;
        }
        if (spills) spill(id, length);
        data += inline;
        pending += 1;
        id += 1;
      }
      insertIds(h.pages, call.pos, call.lengths.length);
      break;
    }
    case "remove": {
      const removed = new Set(state.order.slice(call.pos, call.pos + call.n));
      removeIds(call.pos, call.n);
      state.order.slice(call.pos, call.pos + call.n).forEach(record);
      if (h.layout === 2) {
        let slotHigh = h.slotHigh;
        while (slotHigh > 0) {
          const slotBox = Math.floor((slotHigh - 1) / h.slotsPerBox);
          slots(slotHigh - 1);
          const hasLive = [...state.records.keys()].some(
            (id) =>
              !removed.has(id) && Math.floor(id / h.slotsPerBox) === slotBox,
          );
          if (hasLive) break;
          slotHigh = slotBox * h.slotsPerBox;
        }
      }
      break;
    }
    case "move":
      if (call.n > 0 && call.from !== call.to) {
        insertIds(removeIds(call.from, call.n), call.to, call.n);
      }
      break;
  }
  return { boxes: [...boxes], references };
}

/** The lowest free ids below `slotHigh`, for reuse in either slot layout. */
export function freeIds(state: ListState, n: number): number[] {
  const ids: number[] = [];
  for (let id = 0; id < state.header.slotHigh && ids.length < n; id++) {
    if (!state.records.has(id)) ids.push(id);
  }
  return ids;
}
