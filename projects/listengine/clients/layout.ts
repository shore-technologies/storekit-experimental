/**
 * The list engine off chain: the names of the boxes of a list, a reader, a
 * model of the contract and a builder of calls.
 *
 * Every list layout is one engine on chain (`src/index.algo.ts`). A list is
 * the box `<stem>.meta` and up to two parts:
 *
 * - a sequence: items of `itemSize` bytes in page boxes `<stem>[id]`, with
 *   the page directory at the end of the meta box;
 * - a slot store: records of `recordSize` bytes in boxes `<stem>.slots[n]`,
 *   each led by a bitmap of its live slots.
 *
 * The contract does the mutations and checks the structure. It never
 * searches: a call names the page, the offset and the slot ids. This module
 * holds the model that works those out, {@link applyEngineOp}, which is the
 * contract call for call, and {@link EngineBuilder}, which turns edits of a
 * list into calls.
 *
 * It is `packages/objects/src/engine.ts` of StoreKit with the constants,
 * the error and the reader type that it imported there written out here.
 *
 * @module list-engine/layout
 */

/** The bytes of the longest box name. */
const MAX_KEY_SIZE = 64;
/** Minimum balance of a box, in microAlgo. */
const PER_BOX = 2500n;
/** Minimum balance of each byte of a box and of its name, in microAlgo. */
const PER_UNIT = 400n;

/** A box name, or a list, is larger than the engine or a call can take. */
export class MaxSizeError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "MaxSizeError";
  }
}

/** What reads a box: an `Algodv2` client is one. */
export interface BoxReader {
  getApplicationBoxByName(
    appId: bigint,
    boxName: Uint8Array,
  ): {
    do(): Promise<{ value: Uint8Array }>;
  };
}

/** Largest page box and largest slot box, in bytes. */
export const ENGINE_BOX_SIZE = 2048;
/** Bytes of the meta box before the record type. */
export const ENGINE_HEADER_SIZE = 21;
/**
 * Bytes of items and records that {@link EngineBuilder} puts in one call.
 * It is the figure of StoreKit, which keeps the arguments of an app call
 * under 2,048 bytes in all. The contract takes whatever a call can carry.
 */
export const ENGINE_CALL_BYTES = 1900;
/** Largest record of a list: one record and its slot id fit one call. */
export const ENGINE_MAX_RECORD = ENGINE_CALL_BYTES - 4;
/** Boxes that one `drop` call deletes. */
const DROP_BOXES = 3;
/**
 * Opcodes that the list calls of one transaction group may use, as
 * {@link engineCallCost} counts them. A call buys the opcodes that it needs
 * beyond its own 700 with inner transactions of 700 opcodes each. The
 * protocol takes 256 of them in a group, but `@algosdk/transaction-composer`
 * simulates a group with an allowance of 100,000 microAlgo, which pays for
 * 100 at the minimum fee: some 67,000 opcodes. The estimate is above what a
 * call uses, and this is below what such a group can buy. The builder does
 * not group calls; a sender that does keeps to this.
 */
export const ENGINE_GROUP_COST = 60_000;
/**
 * Slots that one call names. Each slot of a call may be a run of its own,
 * and a freed slot may cut free slots from the end of its box: at 285
 * opcodes a slot, this many stay under {@link ENGINE_GROUP_COST}.
 */
const SLOT_CALL_MAX = 200;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const EMPTY = new Uint8Array();

/** One page of the sequence of a list. */
export interface EnginePage {
  /** Number in the name of the page box. */
  id: number;
  /** The items of the page, side by side. */
  items: Uint8Array;
}

/** A list as its boxes hold it. */
export interface EngineList {
  /** Width of an item of the sequence; 0 without a sequence. */
  itemSize: number;
  /** Size of a record of the slot store; 0 without a slot store. */
  recordSize: number;
  /** Slots in one slot box. */
  perBox: number;
  /** ARC-4 type of a record, kept for readers. */
  recordType: string;
  /** A `drop` has started: the list takes no other call. */
  dropping: boolean;
  /** The next unused slot id. */
  high: number;
  /** The next unused page id. */
  nextPageId: number;
  /** The pages, in the order of the directory. */
  pages: EnginePage[];
  /** The live slots by id. */
  slots: Map<number, Uint8Array>;
}

/** One call of the ListEngine contract. */
export type EngineCall =
  | {
      kind: "create";
      itemSize: number;
      recordSize: number;
      recordType: string;
    }
  | {
      kind: "insert";
      page: number;
      fresh: boolean;
      offset: number;
      items: Uint8Array;
      records: Uint8Array;
    }
  | { kind: "remove"; page: number; offset: number; n: number; ids: Uint8Array }
  | { kind: "set"; page: number; at: number; data: Uint8Array }
  | {
      kind: "move";
      fromPage: number;
      fromOffset: number;
      n: number;
      toPage: number;
      toFresh: boolean;
      toOffset: number;
    }
  | { kind: "drop"; maxBoxes: number };

/** A planned call: the call, the list it goes to and the boxes it touches. */
export type EngineOp = EngineCall & {
  /** Box-name stem of the list: its prefix and its path. */
  stem: string;
  /** Names of the boxes that the call reads or writes. */
  boxNames: Uint8Array[];
  /**
   * The call only gives deposit back. The freeing calls of a plan are its
   * first calls, so a save may send them before it funds the growth.
   */
  frees: boolean;
  /**
   * Opcodes that the call uses at most ({@link engineCallCost}). The calls
   * of one group stay within {@link ENGINE_GROUP_COST} together.
   */
  cost: number;
};

// --- Names ------------------------------------------------------------------

function checkedName(name: string): Uint8Array {
  const bytes = encoder.encode(name);
  if (bytes.length > MAX_KEY_SIZE) {
    throw new MaxSizeError(
      `Box name "${name}" is ${bytes.length} bytes; the limit is ${MAX_KEY_SIZE}`,
    );
  }
  return bytes;
}

/** Name of the meta box of the list `stem`. */
export function engineMetaName(stem: string): Uint8Array {
  return checkedName(`${stem}.meta`);
}

/** Name of the page box `id` of the list `stem`. */
export function enginePageName(stem: string, id: number): Uint8Array {
  return checkedName(`${stem}[${id}]`);
}

/** Name of the slot box `n` of the list `stem`. */
export function engineSlotsName(stem: string, n: number): Uint8Array {
  return checkedName(`${stem}.slots[${n}]`);
}

/** Slots in one slot box of records of `recordSize` bytes. */
export function slotsPerBox(recordSize: number): number {
  return recordSize === 0 ? 0 : Math.floor(16384 / (8 * recordSize + 1));
}

const bitmapSize = (perBox: number) => Math.ceil(perBox / 8);

/** Items of `itemSize` bytes that {@link EngineBuilder} puts in one page. */
export function enginePageSize(itemSize: number): number {
  return Math.max(1, Math.floor(ENGINE_CALL_BYTES / itemSize));
}

/** Minimum balance that one box locks, in microAlgo. */
function boxDeposit(name: Uint8Array, size: number): bigint {
  return PER_BOX + BigInt(name.length + size) * PER_UNIT;
}

/**
 * Minimum balance of the list `stem` written afresh with `count` items or
 * records, as {@link EngineBuilder} lays it out.
 */
export function freshEngineDeposit(
  stem: string,
  shape: { itemSize: number; recordSize: number; recordType: string },
  count: number,
): bigint {
  const { itemSize: w, recordSize: r } = shape;
  const perPage = w > 0 ? enginePageSize(w) : 0;
  const pages = w > 0 ? Math.ceil(count / perPage) : 0;
  let total = boxDeposit(
    engineMetaName(stem),
    ENGINE_HEADER_SIZE + encoder.encode(shape.recordType).length + 4 * pages,
  );
  for (let page = 0; page < pages; page++) {
    const items = Math.min(perPage, count - page * perPage);
    total += boxDeposit(enginePageName(stem, page), items * w);
  }
  if (r > 0) {
    const perBox = slotsPerBox(r);
    for (let n = 0; n * perBox < count; n++) {
      const slots = Math.min(perBox, count - n * perBox);
      total += boxDeposit(
        engineSlotsName(stem, n),
        bitmapSize(perBox) + slots * r,
      );
    }
  }
  return total;
}

// --- Reading ----------------------------------------------------------------

/** The meta box of a list, decoded. */
export interface EngineMeta {
  itemSize: number;
  recordSize: number;
  perBox: number;
  recordType: string;
  dropping: boolean;
  /** Items of the sequence, or live slots without one. */
  count: number;
  high: number;
  nextPageId: number;
  /** The page directory: page id and items of each page. */
  directory: Array<{ id: number; items: number }>;
}

/** Decode the meta box of a list. */
export function decodeEngineMeta(bytes: Uint8Array): EngineMeta {
  const malformed = () => new TypeError("Malformed list metadata");
  if (bytes.length < ENGINE_HEADER_SIZE) throw malformed();
  if (bytes[0] !== 0x01 && bytes[0] !== 0x81) throw malformed();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const itemSize = view.getUint16(1);
  const recordSize = view.getUint16(3);
  const perBox = view.getUint16(5);
  const pages = view.getUint16(17);
  const directoryAt = view.getUint16(19);
  if (
    itemSize + recordSize === 0 ||
    perBox !== slotsPerBox(recordSize) ||
    directoryAt < ENGINE_HEADER_SIZE ||
    bytes.length !== directoryAt + 4 * pages
  ) {
    throw malformed();
  }
  const directory: EngineMeta["directory"] = [];
  for (let at = directoryAt; at < bytes.length; at += 4) {
    directory.push({ id: view.getUint16(at), items: view.getUint16(at + 2) });
  }
  return {
    itemSize,
    recordSize,
    perBox,
    recordType: decoder.decode(bytes.subarray(ENGINE_HEADER_SIZE, directoryAt)),
    dropping: bytes[0] === 0x81,
    count: view.getUint32(7),
    high: view.getUint32(11),
    nextPageId: view.getUint16(15),
    directory,
  };
}

function isNotFound(error: unknown): boolean {
  const status =
    (error as { status?: number })?.status ??
    (error as { response?: { status?: number } })?.response?.status;
  return status === 404 || /box not found/i.test(String(error));
}

async function readBox(
  reader: BoxReader,
  appId: bigint,
  name: Uint8Array,
): Promise<Uint8Array | null> {
  try {
    return (await reader.getApplicationBoxByName(appId, name).do()).value;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * Read the list `stem` from its boxes, or `null` when it has no meta box. A
 * list that is being dropped is read too: what is left of it.
 */
export async function readEngineList(
  reader: BoxReader,
  appId: bigint,
  stem: string,
): Promise<EngineList | null> {
  const header = await readBox(reader, appId, engineMetaName(stem));
  if (!header) return null;
  const meta = decodeEngineMeta(header);
  const changed = () =>
    new Error(`The list "${stem}" changed while it was read`);

  const pages = await Promise.all(
    meta.directory.map(async ({ id, items }) => {
      const value = await readBox(reader, appId, enginePageName(stem, id));
      if (!value || value.length !== items * meta.itemSize) throw changed();
      return { id, items: value };
    }),
  );

  const slots = new Map<number, Uint8Array>();
  if (meta.recordSize > 0) {
    const bitmap = bitmapSize(meta.perBox);
    const boxes = Math.ceil(meta.high / meta.perBox);
    const values = await Promise.all(
      Array.from({ length: boxes }, (_, n) =>
        readBox(reader, appId, engineSlotsName(stem, n)),
      ),
    );
    values.forEach((value, n) => {
      if (!value) return;
      if (
        value.length < bitmap ||
        (value.length - bitmap) % meta.recordSize !== 0
      ) {
        throw changed();
      }
      const held = (value.length - bitmap) / meta.recordSize;
      for (let index = 0; index < held; index++) {
        if (((value[index >> 3] >> (7 - (index & 7))) & 1) === 0) continue;
        const at = bitmap + index * meta.recordSize;
        slots.set(
          n * meta.perBox + index,
          value.slice(at, at + meta.recordSize),
        );
      }
    });
  }

  const list: EngineList = {
    itemSize: meta.itemSize,
    recordSize: meta.recordSize,
    perBox: meta.perBox,
    recordType: meta.recordType,
    dropping: meta.dropping,
    high: meta.high,
    nextPageId: meta.nextPageId,
    pages,
    slots,
  };
  if (!meta.dropping && meta.count !== engineCount(list)) throw changed();
  return list;
}

// --- The model --------------------------------------------------------------

/** Items of the sequence of a list, or its live slots without a sequence. */
export function engineCount(list: EngineList): number {
  if (list.itemSize === 0) return list.slots.size;
  return list.pages.reduce(
    (count, page) => count + page.items.length / list.itemSize,
    0,
  );
}

/** A copy of a list that {@link applyEngineOp} may change. */
export function cloneEngineList(list: EngineList): EngineList {
  return {
    ...list,
    pages: list.pages.map((page) => ({ ...page })),
    slots: new Map(list.slots),
  };
}

/** The items of the sequence of a list, in order, as one byte string. */
export function engineItems(list: EngineList): Uint8Array {
  return concat(list.pages.map((page) => page.items));
}

/** The slot ids that the sequence of an ordered list links, in order. */
export function engineIds(list: EngineList): number[] {
  return list.pages.flatMap((page) => decodeIds(page.items, list.itemSize));
}

/** Every box of a list and its size in bytes. */
export function engineBoxes(
  stem: string,
  list: EngineList,
): Array<{ name: Uint8Array; size: number }> {
  const boxes = [
    {
      name: engineMetaName(stem),
      size:
        ENGINE_HEADER_SIZE +
        encoder.encode(list.recordType).length +
        4 * list.pages.length,
    },
    ...list.pages.map((page) => ({
      name: enginePageName(stem, page.id),
      size: page.items.length,
    })),
  ];
  if (list.recordSize > 0) {
    // A slot box ends after its last live slot.
    const last = new Map<number, number>();
    for (const id of list.slots.keys()) {
      const n = Math.floor(id / list.perBox);
      const index = id % list.perBox;
      if (index >= (last.get(n) ?? -1)) last.set(n, index);
    }
    for (const [n, index] of [...last].sort((a, b) => a[0] - b[0])) {
      boxes.push({
        name: engineSlotsName(stem, n),
        size: bitmapSize(list.perBox) + (index + 1) * list.recordSize,
      });
    }
  }
  return boxes;
}

/** Minimum balance that the boxes of a list lock, in microAlgo. */
export function engineDeposit(stem: string, list: EngineList): bigint {
  return engineBoxes(stem, list).reduce(
    (total, box) => total + boxDeposit(box.name, box.size),
    0n,
  );
}

/** Minimum balance of the meta box and the pages of a list. */
function sequenceDeposit(stem: string, list: EngineList): bigint {
  return engineDeposit(stem, { ...list, recordSize: 0 });
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(
    parts.reduce((length, part) => length + part.length, 0),
  );
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}

/** Slot ids as the bytes of a call: `width` bytes each, big-endian. */
export function encodeIds(ids: readonly number[], width: number): Uint8Array {
  const bytes = new Uint8Array(ids.length * width);
  ids.forEach((id, i) => {
    if (id < 0 || id >= 2 ** (8 * width)) {
      throw new RangeError(`Slot id ${id} does not fit ${width} bytes`);
    }
    let value = id;
    for (let byte = width - 1; byte >= 0; byte--) {
      bytes[i * width + byte] = value & 0xff;
      value = Math.floor(value / 256);
    }
  });
  return bytes;
}

/** The slot ids in the bytes of a call or of a page. */
export function decodeIds(bytes: Uint8Array, width: number): number[] {
  const ids: number[] = [];
  for (let at = 0; at + width <= bytes.length; at += width) {
    let id = 0;
    for (let byte = 0; byte < width; byte++) id = id * 256 + bytes[at + byte];
    ids.push(id);
  }
  return ids;
}

/** A call that the contract rejects. The message is its error code. */
function rejected(code: string): Error {
  return new Error(`The list call is rejected: ${code}`);
}

function splice(
  list: EngineList,
  stem: string,
  boxes: Set<string>,
  page: number,
  fresh: boolean,
  offset: number,
  remove: number,
  data: Uint8Array,
): Uint8Array {
  const w = list.itemSize;
  if (w === 0 || data.length % w !== 0) throw rejected("ERR:DATALEN");
  if (fresh) {
    if (page > list.pages.length) throw rejected("ERR:OOB");
    if (list.nextPageId >= 65535) throw rejected("ERR:PAGEID");
    list.pages.splice(page, 0, { id: list.nextPageId, items: EMPTY });
    list.nextPageId += 1;
  }
  if (page >= list.pages.length) throw rejected("ERR:OOB");
  const { id, items } = list.pages[page];
  const count = items.length / w;
  if (offset + remove > count) throw rejected("ERR:OOB");
  const next = count - remove + data.length / w;
  if (next * w > ENGINE_BOX_SIZE) throw rejected("ERR:FULL");
  boxes.add(`${stem}[${id}]`);
  const removed = items.slice(offset * w, (offset + remove) * w);
  if (next === 0) {
    list.pages.splice(page, 1);
  } else {
    list.pages[page] = {
      id,
      items: concat([
        items.subarray(0, offset * w),
        data,
        items.subarray((offset + remove) * w),
      ]),
    };
  }
  return removed;
}

function put(
  list: EngineList,
  stem: string,
  boxes: Set<string>,
  ids: Uint8Array,
  width: number,
  records: Uint8Array,
): void {
  const r = list.recordSize;
  if (ids.length % width !== 0 || ids.length * r !== records.length * width) {
    throw rejected("ERR:DATALEN");
  }
  decodeIds(ids, width).forEach((id, i) => {
    if (id > list.high) throw rejected("ERR:SKIP");
    if (list.slots.has(id)) throw rejected("ERR:INUSE");
    if (id === list.high) list.high += 1;
    list.slots.set(id, records.slice(i * r, (i + 1) * r));
    boxes.add(`${stem}.slots[${Math.floor(id / list.perBox)}]`);
  });
  if (list.high >= 2 ** 32) throw rejected("ERR:FULL");
}

function free(
  list: EngineList,
  stem: string,
  boxes: Set<string>,
  ids: Uint8Array,
  width: number,
): void {
  if (ids.length % width !== 0) throw rejected("ERR:DATALEN");
  for (const id of decodeIds(ids, width)) {
    if (!list.slots.delete(id)) throw rejected("ERR:DEAD");
    boxes.add(`${stem}.slots[${Math.floor(id / list.perBox)}]`);
  }
}

/**
 * Opcodes of the parts of a call, measured in StoreKit on the Crate
 * contract with page numbers of one digit and rounded up by a fifth or
 * more: a longer number costs 19 opcodes a digit for each name that is
 * built, and each purchase of budget, one for every 700 opcodes, costs 21.
 * The tests of this project hold the ListEngine contract to them: no call
 * that they send uses more than {@link engineCallCost} says.
 */
const COST = {
  create: 300,
  /** An insert, a removal or an overwrite in one page: at most 439. */
  page: 650,
  /** Two pages: at most 601. */
  move: 900,
  /** The record of one slot: 195. */
  setSlot: 350,
  /** A call on a slot store before its runs: some 255. */
  slots: 400,
  /** Each run of slot ids, its slots apart: 166 to write, 155 to free. */
  run: 200,
  /** Each slot of a run: 40 to write, 42 to free. */
  slot: 50,
  /** Each free slot that is cut from the end of a box: 26. */
  cut: 35,
  drop: 300,
  /** Each box that a drop deletes: some 30. */
  dropBox: 120,
};

/** Runs of `ids` as the contract takes them: counting up inside one box. */
function slotRuns(ids: readonly number[], perBox: number): number {
  let runs = 0;
  ids.forEach((id, i) => {
    const previous = ids[i - 1];
    if (
      i === 0 ||
      id !== previous + 1 ||
      Math.floor(id / perBox) !== Math.floor(previous / perBox)
    ) {
      runs += 1;
    }
  });
  return runs;
}

/**
 * Opcodes that the contract uses for `call` on `list`, at most. The contract
 * buys what it needs itself; a sender uses this to keep the calls of a group
 * within what one group can buy ({@link ENGINE_GROUP_COST}). A call that the
 * contract would reject gets the cost of its kind.
 */
export function engineCallCost(
  list: EngineList | null,
  call: EngineCall,
): number {
  if (call.kind === "create") return COST.create;
  if (call.kind === "drop") return COST.drop + COST.dropBox * call.maxBoxes;
  if (call.kind === "move") return COST.move;
  if (!list) return COST.page;
  const sequence = list.itemSize > 0;
  if (list.recordSize === 0) return COST.page;
  if (call.kind === "set") return COST.setSlot;

  const width = sequence ? list.itemSize : 4;
  let ids: number[];
  if (call.kind === "insert") {
    ids = decodeIds(call.items, width);
  } else if (sequence) {
    const items = list.pages[call.page]?.items ?? EMPTY;
    ids = decodeIds(
      items.subarray(call.offset * width, (call.offset + call.n) * width),
      width,
    );
  } else {
    ids = decodeIds(call.ids, width);
  }
  let cost =
    COST.slots +
    (sequence ? COST.page : 0) +
    COST.run * slotRuns(ids, list.perBox) +
    COST.slot * ids.length;
  if (call.kind === "remove") {
    // A box ends after its last live slot. The slots from that one down to
    // the last that stays live are cut from the box, one by one.
    const gone = new Set(ids);
    for (const n of new Set(ids.map((id) => Math.floor(id / list.perBox)))) {
      let before = 0;
      let after = 0;
      for (let index = list.perBox - 1; index >= 0 && after === 0; index--) {
        const id = n * list.perBox + index;
        if (!list.slots.has(id)) continue;
        if (before === 0) before = index + 1;
        if (!gone.has(id)) after = index + 1;
      }
      cost += COST.cut * (before - after);
    }
  }
  return cost;
}

/**
 * Do to `list` what the contract does for `call`, and say which boxes the
 * call touches. `list` is changed in place; the list after the call is
 * returned, `null` once a drop has deleted it. A call that the contract
 * rejects throws.
 */
export function applyEngineOp(
  list: EngineList | null,
  stem: string,
  call: EngineCall,
): { list: EngineList | null; boxes: string[] } {
  const boxes = new Set([`${stem}.meta`]);
  const done = (after: EngineList | null) => ({
    list: after,
    boxes: [...boxes],
  });

  if (call.kind === "create") {
    const { itemSize: w, recordSize: r } = call;
    if (list) throw rejected("ERR:EXISTS");
    if (w > ENGINE_BOX_SIZE || r >= ENGINE_BOX_SIZE || w + r === 0) {
      throw rejected("ERR:SIZE");
    }
    if (r !== 0 && w > 4) throw rejected("ERR:SIZE");
    return done({
      itemSize: w,
      recordSize: r,
      perBox: slotsPerBox(r),
      recordType: call.recordType,
      dropping: false,
      high: 0,
      nextPageId: 0,
      pages: [],
      slots: new Map(),
    });
  }
  if (!list) throw rejected("ERR:NEXIST");

  if (call.kind === "drop") {
    list.dropping = true;
    let left = call.maxBoxes;
    while (list.pages.length > 0 && left > 0) {
      boxes.add(`${stem}[${list.pages.pop()!.id}]`);
      left -= 1;
    }
    while (list.high > 0 && left > 0) {
      const n = Math.floor((list.high - 1) / list.perBox);
      boxes.add(`${stem}.slots[${n}]`);
      list.high = n * list.perBox;
      for (const id of [...list.slots.keys()]) {
        if (id >= list.high) list.slots.delete(id);
      }
      left -= 1;
    }
    return done(list.pages.length + list.high === 0 && left > 0 ? null : list);
  }
  if (list.dropping) throw rejected("ERR:NEXIST");

  const width = list.itemSize === 0 ? 4 : list.itemSize;
  switch (call.kind) {
    case "insert":
      if (list.recordSize > 0) {
        put(list, stem, boxes, call.items, width, call.records);
      } else if (call.records.length !== 0) {
        throw rejected("ERR:DATALEN");
      }
      if (list.itemSize > 0) {
        splice(
          list,
          stem,
          boxes,
          call.page,
          call.fresh,
          call.offset,
          0,
          call.items,
        );
      }
      break;
    case "remove": {
      let gone = call.ids;
      if (list.itemSize > 0) {
        if (call.ids.length !== 0) throw rejected("ERR:DATALEN");
        gone = splice(
          list,
          stem,
          boxes,
          call.page,
          false,
          call.offset,
          call.n,
          EMPTY,
        );
      }
      if (list.recordSize > 0) free(list, stem, boxes, gone, width);
      break;
    }
    case "set":
      if (list.recordSize === 0) {
        splice(
          list,
          stem,
          boxes,
          call.page,
          false,
          call.at,
          Math.floor(call.data.length / list.itemSize),
          call.data,
        );
      } else {
        if (call.data.length !== list.recordSize) throw rejected("ERR:DATALEN");
        if (!list.slots.has(call.at)) throw rejected("ERR:DEAD");
        list.slots.set(call.at, call.data.slice());
        boxes.add(`${stem}.slots[${Math.floor(call.at / list.perBox)}]`);
      }
      break;
    case "move": {
      const items = splice(
        list,
        stem,
        boxes,
        call.fromPage,
        false,
        call.fromOffset,
        call.n,
        EMPTY,
      );
      splice(
        list,
        stem,
        boxes,
        call.toPage,
        call.toFresh,
        call.toOffset,
        0,
        items,
      );
      break;
    }
  }
  return done(list);
}

// --- Building calls ---------------------------------------------------------

/**
 * Turns edits of one list into calls. Every edit is applied to the model as
 * it is planned, so the next edit is planned against the list as the calls
 * so far leave it, and `list` is the list after the plan.
 *
 * The page policy is here, not in the contract: a page is filled to the
 * brim, a full page is split where an insert lands in its middle, and
 * neighbours that fit half a page together are merged after a removal.
 */
export class EngineBuilder {
  readonly ops: EngineOp[] = [];
  list: EngineList | null;
  private freeing = true;
  private sequencePeak = 0n;

  constructor(
    readonly stem: string,
    current: EngineList | null,
  ) {
    this.list = current ? cloneEngineList(current) : null;
  }

  /** Plan one call. `frees` marks a call that only gives deposit back. */
  call(call: EngineCall, frees = false): void {
    if (call.kind === "move" && !frees && this.list) {
      // A move may delete the page that it empties: the deposit before it
      // can be more than the deposit after the plan.
      const before = sequenceDeposit(this.stem, this.list);
      if (before > this.sequencePeak) this.sequencePeak = before;
    }
    // Before the model changes the list: the cost is that of the call on
    // the list as it is.
    const cost = engineCallCost(this.list, call);
    const { list, boxes } = applyEngineOp(this.list, this.stem, call);
    this.list = list;
    if (!frees) this.freeing = false;
    this.ops.push({
      ...call,
      stem: this.stem,
      boxNames: boxes.map(checkedName),
      frees: frees && this.freeing,
      cost,
    });
  }

  /**
   * The most that the boxes of the list lock while the calls that do not
   * free run, in microAlgo: the deposit after the plan, or more when a call
   * on the way deletes a page.
   */
  get peak(): bigint {
    if (!this.list) return 0n;
    const after = engineDeposit(this.stem, this.list);
    const peak =
      this.sequencePeak + after - sequenceDeposit(this.stem, this.list);
    return peak > after ? peak : after;
  }

  private get live(): EngineList {
    if (!this.list) throw new Error(`The list "${this.stem}" does not exist`);
    return this.list;
  }

  /** Create the empty list. */
  create(itemSize: number, recordSize: number, recordType: string): void {
    this.call({ kind: "create", itemSize, recordSize, recordType });
  }

  /** Delete the list, a few boxes a call. */
  drop(): void {
    while (this.list) this.call({ kind: "drop", maxBoxes: DROP_BOXES }, true);
  }

  /**
   * Page and slot boxes that one call may touch. StoreKit counts 1,024 bytes
   * of box access for each of the eight box references of a transaction,
   * which the meta box and the touched boxes share. A reference buys 2,048
   * bytes on the LocalNet of this repository, so the figure is on the safe
   * side: three boxes beside a meta box of up to 2,048 bytes.
   */
  private dataBoxes(needed = 1): number {
    const meta =
      ENGINE_HEADER_SIZE +
      encoder.encode(this.live.recordType).length +
      4 * (this.live.pages.length + 1);
    const room = Math.floor((8 * 1024 - meta) / ENGINE_BOX_SIZE);
    if (room < needed) {
      throw new MaxSizeError(
        `The list "${this.stem}" has too many pages for one call to change it`,
      );
    }
    return room;
  }

  // --- The sequence -------------------------------------------------------

  /**
   * Items that the builder puts in a page: what one call carries, so that a
   * page is written by one call. The contract takes pages of up to
   * {@link ENGINE_BOX_SIZE} bytes.
   */
  get pageSize(): number {
    return enginePageSize(this.live.itemSize);
  }

  private count(page: number): number {
    return this.live.pages[page].items.length / this.live.itemSize;
  }

  /**
   * Where the item at `position` is: its page and its offset there. The
   * position after the last item of a page is the end of that page.
   */
  private locate(position: number): { page: number; offset: number } {
    let before = 0;
    const pages = this.live.pages.length;
    for (let page = 0; page < pages; page++) {
      const count = this.count(page);
      if (position <= before + count)
        return { page, offset: position - before };
      before += count;
    }
    if (pages === 0 && position === 0) return { page: 0, offset: 0 };
    throw new RangeError(`Position ${position} is past the end of the list`);
  }

  /** The longest prefix of `ids` that lies in at most `boxes` slot boxes. */
  private withinSlotBoxes(ids: readonly number[], boxes: number): number {
    const seen = new Set<number>();
    for (let i = 0; i < ids.length; i++) {
      seen.add(Math.floor(ids[i] / this.live.perBox));
      if (seen.size > boxes) return i;
    }
    return ids.length;
  }

  /** Remove `n` items from `position` on, and the slots that they name. */
  removeItems(position: number, n: number): void {
    const { itemSize: w, recordSize: r } = this.live;
    while (n > 0) {
      let { page, offset } = this.locate(position);
      if (offset === this.count(page)) {
        page += 1;
        offset = 0;
      }
      let take = Math.min(n, this.count(page) - offset);
      if (r > 0) {
        take = Math.min(take, SLOT_CALL_MAX);
        const ids = decodeIds(
          this.live.pages[page].items.subarray(offset * w, (offset + take) * w),
          w,
        );
        take = this.withinSlotBoxes(ids, this.dataBoxes(2) - 1);
      }
      this.call({ kind: "remove", page, offset, n: take, ids: EMPTY }, true);
      n -= take;
    }
  }

  /** Merge neighbouring pages that fit half a page together. */
  mergePages(): void {
    for (let page = 0; page + 1 < this.live.pages.length;) {
      const here = this.count(page);
      const next = this.count(page + 1);
      if ((here + next) * 2 > this.pageSize) {
        page += 1;
        continue;
      }
      this.dataBoxes(2);
      this.call(
        {
          kind: "move",
          fromPage: page + 1,
          fromOffset: 0,
          n: next,
          toPage: page,
          toFresh: false,
          toOffset: here,
        },
        true,
      );
    }
  }

  /**
   * Make room for an item at `position` and say where it goes: a page, an
   * offset and how many items fit there. A full page is split when the
   * position is in its middle.
   */
  private place(position: number): {
    page: number;
    fresh: boolean;
    offset: number;
    room: number;
  } {
    const size = this.pageSize;
    const pages = this.live.pages.length;
    if (pages === 0) return { page: 0, fresh: true, offset: 0, room: size };
    const { page, offset } = this.locate(position);
    const count = this.count(page);
    if (count < size) return { page, fresh: false, offset, room: size - count };
    if (offset === 0) return { page, fresh: true, offset: 0, room: size };
    if (offset === count) {
      const next = page + 1 < pages ? this.count(page + 1) : size;
      return next < size
        ? { page: page + 1, fresh: false, offset: 0, room: size - next }
        : { page: page + 1, fresh: true, offset: 0, room: size };
    }
    this.dataBoxes(2);
    this.call({
      kind: "move",
      fromPage: page,
      fromOffset: offset,
      n: count - offset,
      toPage: page + 1,
      toFresh: true,
      toOffset: 0,
    });
    return { page, fresh: false, offset, room: size - offset };
  }

  /**
   * Insert items at `position`. With a slot store, `items` are slot ids and
   * `records` the records that they get.
   */
  insertItems(
    position: number,
    items: Uint8Array,
    records: Uint8Array = EMPTY,
  ): void {
    const { itemSize: w, recordSize: r } = this.live;
    const total = items.length / w;
    const perCall = Math.min(
      Math.max(1, Math.floor(ENGINE_CALL_BYTES / (w + r))),
      r > 0 ? SLOT_CALL_MAX : Infinity,
    );
    for (let done = 0; done < total;) {
      const spot = this.place(position + done);
      let take = Math.min(spot.room, total - done, perCall);
      if (r > 0) {
        const ids = decodeIds(items.subarray(done * w, (done + take) * w), w);
        take = this.withinSlotBoxes(ids, this.dataBoxes(2) - 1);
      }
      this.call({
        kind: "insert",
        page: spot.page,
        fresh: spot.fresh,
        offset: spot.offset,
        items: items.slice(done * w, (done + take) * w),
        records: records.slice(done * r, (done + take) * r),
      });
      done += take;
    }
  }

  /** Overwrite the items from `position` on with `data`. No slot store. */
  setItems(position: number, data: Uint8Array): void {
    const w = this.live.itemSize;
    const perCall = Math.max(1, Math.floor(ENGINE_CALL_BYTES / w));
    const total = data.length / w;
    for (let done = 0; done < total;) {
      let { page, offset } = this.locate(position + done);
      if (offset === this.count(page)) {
        page += 1;
        offset = 0;
      }
      const take = Math.min(this.count(page) - offset, total - done, perCall);
      this.call({
        kind: "set",
        page,
        at: offset,
        data: data.slice(done * w, (done + take) * w),
      });
      done += take;
    }
  }

  /**
   * Move the item at position `from` so that it ends at position `to`. Its
   * slot and its record stay as they are.
   */
  moveItem(from: number, to: number): void {
    if (from === to) return;
    // Where the item goes, as the sequence is before it is taken out.
    const spot = this.place(to < from ? to : to + 1);
    let source = this.locate(from);
    if (source.offset === this.count(source.page)) {
      source = { page: source.page + 1, offset: 0 };
    }
    // The call names the target as the directory is after the item is out.
    let { page, offset } = spot;
    if (!spot.fresh && page === source.page) {
      if (offset > source.offset) offset -= 1;
    } else if (this.count(source.page) === 1 && page > source.page) {
      page -= 1;
    }
    this.dataBoxes(2);
    this.call({
      kind: "move",
      fromPage: source.page,
      fromOffset: source.offset,
      n: 1,
      toPage: page,
      toFresh: spot.fresh,
      toOffset: offset,
    });
  }

  // --- The slot store -----------------------------------------------------

  /** Bytes of a slot id in a call. */
  get idWidth(): number {
    return this.live.itemSize === 0 ? 4 : this.live.itemSize;
  }

  /**
   * The `n` lowest free slot ids from `from` on, in rising order. Taken in
   * this order, no id skips past the next unused one.
   */
  freeIds(n: number, from = 0, taken?: ReadonlySet<number>): number[] {
    const ids: number[] = [];
    for (let id = from; ids.length < n; id++) {
      if (!this.live.slots.has(id) && !taken?.has(id)) ids.push(id);
    }
    return ids;
  }

  /** Write records into free slots of a list without a sequence. */
  putSlots(ids: readonly number[], records: readonly Uint8Array[]): void {
    const r = this.live.recordSize;
    const perCall = Math.min(
      Math.max(1, Math.floor(ENGINE_CALL_BYTES / (4 + r))),
      SLOT_CALL_MAX,
    );
    for (let done = 0; done < ids.length;) {
      const take = this.withinSlotBoxes(
        ids.slice(done, done + perCall),
        this.dataBoxes(),
      );
      this.call({
        kind: "insert",
        page: 0,
        fresh: false,
        offset: 0,
        items: encodeIds(ids.slice(done, done + take), 4),
        records: concat(records.slice(done, done + take)),
      });
      done += take;
    }
  }

  /** Free live slots of a list without a sequence. */
  freeSlots(ids: readonly number[]): void {
    const perCall = Math.min(Math.floor(ENGINE_CALL_BYTES / 4), SLOT_CALL_MAX);
    for (let done = 0; done < ids.length;) {
      const take = this.withinSlotBoxes(
        ids.slice(done, done + perCall),
        this.dataBoxes(),
      );
      this.call(
        {
          kind: "remove",
          page: 0,
          offset: 0,
          n: 0,
          ids: encodeIds(ids.slice(done, done + take), 4),
        },
        true,
      );
      done += take;
    }
  }

  /** Overwrite the record of a live slot. */
  setSlot(id: number, record: Uint8Array): void {
    this.call({ kind: "set", page: 0, at: id, data: record });
  }
}
