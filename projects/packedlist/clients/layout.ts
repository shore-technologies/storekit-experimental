/**
 * The boxes of a PackedList, read off chain: their names, the encoding of
 * slot indexes and moves, and a reader that checks the boxes of a list
 * against each other.
 *
 * @module packed-list/layout
 */
import type { Algodv2 } from "algosdk";

/** The prefix of every box of a PackedList. */
export const PREFIX = "p_";
/** The slots of one bitmap box. */
export const PER_BITMAP = 16384;
/** The bytes of the header before the schema string. */
export const HEADER_SIZE = 21;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** `p_<name>.meta`: the header and the schema string. */
export const metaBoxName = (name: string) =>
  encoder.encode(`${PREFIX}${name}.meta`);
/** `p_<name>[<n>]`: data box `n`. */
export const dataBoxName = (name: string, n: number) =>
  encoder.encode(`${PREFIX}${name}[${n}]`);
/** `p_<name>.free[<m>]`: the deleted flags of the slots `m * 16384` on. */
export const freeBoxName = (name: string, m: number) =>
  encoder.encode(`${PREFIX}${name}.free[${m}]`);

/** Slot indexes as `insert` and `compact` take them, 8 bytes each. */
export function encodeSlots(indexes: readonly number[]): Uint8Array {
  const out = new Uint8Array(indexes.length * 8);
  const view = new DataView(out.buffer);
  indexes.forEach((index, i) => view.setBigUint64(i * 8, BigInt(index)));
  return out;
}

/** The moves that `compact` returns: where a record was and where it is. */
export function decodeMoves(moves: Uint8Array): Array<[number, number]> {
  if (moves.length % 16 !== 0) {
    throw new RangeError(`${moves.length} bytes are not moves of 16 bytes`);
  }
  const view = new DataView(moves.buffer, moves.byteOffset, moves.byteLength);
  const out: Array<[number, number]> = [];
  for (let at = 0; at < moves.length; at += 16) {
    out.push([
      Number(view.getBigUint64(at)),
      Number(view.getBigUint64(at + 8)),
    ]);
  }
  return out;
}

/** `p_<name>.meta`, decoded. */
export interface ListHeader {
  version: number;
  /** Bytes of a record. */
  valueSize: number;
  /** Records of a full data box. */
  valuesPerBox: number;
  /** Slots in use, the deleted ones included. */
  high: number;
  /** Deleted slots below `high`. */
  holes: number;
  valueSchema: string;
}

export function decodeHeader(box: Uint8Array): ListHeader {
  const view = new DataView(box.buffer, box.byteOffset, box.byteLength);
  return {
    version: view.getUint8(0),
    valueSize: view.getUint16(1),
    valuesPerBox: view.getUint16(3),
    high: Number(view.getBigUint64(5)),
    holes: Number(view.getBigUint64(13)),
    valueSchema: decoder.decode(box.subarray(HEADER_SIZE)),
  };
}

/**
 * The boxes that a call on one slot touches: the header, the data box of
 * the slot and the bitmap box of its range. All three follow from the
 * index and the header. A list without deleted slots has no bitmap box,
 * and a read of it does not look for one.
 */
export function boxesOf(
  name: string,
  header: Pick<ListHeader, "valuesPerBox">,
  index: number,
): string[] {
  return [
    `${PREFIX}${name}.meta`,
    `${PREFIX}${name}[${Math.floor(index / header.valuesPerBox)}]`,
    `${PREFIX}${name}.free[${Math.floor(index / PER_BITMAP)}]`,
  ];
}

/** A list as its boxes hold it. */
export interface ListState {
  header: ListHeader;
  /** The slots 0 to `high - 1`: the bytes in the data box and the flag. */
  slots: Array<{ value: Uint8Array; deleted: boolean }>;
  /** The sizes of the data boxes, in order. */
  dataBoxes: number[];
  /** The bitmap boxes by number. */
  bitmaps: Map<number, Uint8Array>;
  /** The names of the boxes of the list. */
  boxes: string[];
}

const fail = (message: string): never => {
  throw new Error(`PackedList: ${message}`);
};

/** The names of the boxes of an app that start with one of `prefixes`. */
export async function boxNames(
  algod: Algodv2,
  appId: bigint | number,
  ...prefixes: string[]
): Promise<string[]> {
  const { boxes } = await algod.getApplicationBoxes(appId).do();
  return boxes
    .map((box) => decoder.decode(box.name))
    .filter(
      (box) => prefixes.length === 0 || prefixes.some((p) => box.startsWith(p)),
    )
    .sort();
}

/**
 * Reads the list `name` of an app from its boxes, and checks them against
 * each other: every data box but the last is full, the data boxes hold
 * `high` slots, the bitmap boxes flag `holes` slots below `high` and end
 * with a set bit, and the app has no other box of the list.
 *
 * @returns `undefined` when the app has no list of this name
 */
export async function readList(
  algod: Algodv2,
  appId: bigint | number,
  name: string,
): Promise<ListState | undefined> {
  const boxes = await boxNames(
    algod,
    appId,
    `${PREFIX}${name}.`,
    `${PREFIX}${name}[`,
  );
  const meta = `${PREFIX}${name}.meta`;
  if (!boxes.includes(meta)) {
    if (boxes.length > 0) fail(`boxes without a header: ${boxes.join(", ")}`);
    return undefined;
  }
  const values = new Map<string, Uint8Array>();
  for (let at = 0; at < boxes.length; at += 32) {
    const batch = boxes.slice(at, at + 32);
    const read = await Promise.all(
      batch.map(
        async (box) =>
          (await algod.getApplicationBoxByName(appId, encoder.encode(box)).do())
            .value,
      ),
    );
    batch.forEach((box, i) => values.set(box, read[i]));
  }
  const take = (box: string) => {
    const value = values.get(box) ?? fail(`${box} is missing`);
    values.delete(box);
    return value;
  };

  const header = decodeHeader(take(meta));
  if (header.version !== 1) fail(`layout version ${header.version}`);
  const { valueSize, valuesPerBox, high } = header;

  const slots: ListState["slots"] = [];
  const dataBoxes: number[] = [];
  for (let n = 0; n * valuesPerBox < high; n++) {
    const box = take(decoder.decode(dataBoxName(name, n)));
    const held = Math.min(valuesPerBox, high - n * valuesPerBox);
    if (box.length !== held * valueSize) {
      fail(`data box ${n} is ${box.length} bytes for ${held} records`);
    }
    dataBoxes.push(box.length);
    for (let i = 0; i < held; i++) {
      slots.push({
        value: box.subarray(i * valueSize, (i + 1) * valueSize),
        deleted: false,
      });
    }
  }

  const bitmaps: ListState["bitmaps"] = new Map();
  let holes = 0;
  for (const box of [...values.keys()]) {
    if (!box.startsWith(`${PREFIX}${name}.free[`)) continue;
    const m = Number(box.slice(box.indexOf("[") + 1, -1));
    const bits = take(box);
    bitmaps.set(m, bits);
    if (bits.length === 0 || bits.length > PER_BITMAP / 8) {
      fail(`${box} is ${bits.length} bytes`);
    }
    if (bits[bits.length - 1] === 0) fail(`${box} ends with a byte of zeros`);
    bits.forEach((byte, at) => {
      for (let bit = 0; bit < 8; bit++) {
        if ((byte & (0x80 >> bit)) === 0) continue;
        const index = m * PER_BITMAP + at * 8 + bit;
        if (index >= high) fail(`slot ${index} is flagged above high ${high}`);
        slots[index].deleted = true;
        holes += 1;
      }
    });
  }
  if (holes !== header.holes) {
    fail(`${holes} slots are flagged, the header counts ${header.holes}`);
  }
  if (values.size > 0) {
    fail(`boxes that the list does not use: ${[...values.keys()].join(", ")}`);
  }
  return { header, slots, dataBoxes, bitmaps, boxes };
}
