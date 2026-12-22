/**
 * The boxes of a blob, read off chain: their names, and a reader that puts
 * the blob together from its chunks and checks them against the header.
 *
 * @module blob/layout
 */
import type { Algodv2 } from "algosdk";

/** The prefix of every box of a blob. */
export const PREFIX = "b_";
/** The bytes of the header. */
export const HEADER_SIZE = 13;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** `b_<name>.meta`: the header. */
export const metaBoxName = (name: string) =>
  encoder.encode(`${PREFIX}${name}.meta`);
/** `b_<name>[<n>]`: chunk `n`. */
export const chunkBoxName = (name: string, n: number) =>
  encoder.encode(`${PREFIX}${name}[${n}]`);

/** `b_<name>.meta`, decoded. */
export interface BlobHeader {
  version: number;
  /** Bytes of a full chunk. */
  chunkSize: number;
  /** Bytes of the blob. */
  length: number;
}

export function decodeHeader(box: Uint8Array): BlobHeader {
  const view = new DataView(box.buffer, box.byteOffset, box.byteLength);
  return {
    version: view.getUint8(0),
    chunkSize: view.getUint32(1),
    length: Number(view.getBigUint64(5)),
  };
}

/**
 * The chunks that a read or a write of `size` bytes from `offset` on
 * touches, with the header first. They follow from the chunk size.
 */
export function boxesOf(
  name: string,
  header: Pick<BlobHeader, "chunkSize">,
  offset: number,
  size: number,
): string[] {
  const boxes = [`${PREFIX}${name}.meta`];
  if (size === 0) return boxes;
  const last = Math.floor((offset + size - 1) / header.chunkSize);
  for (let n = Math.floor(offset / header.chunkSize); n <= last; n++) {
    boxes.push(`${PREFIX}${name}[${n}]`);
  }
  return boxes;
}

/** A blob as its boxes hold it. */
export interface BlobState {
  header: BlobHeader;
  /** The bytes of the blob. */
  data: Uint8Array;
  /** The sizes of the chunks, in order. */
  chunks: number[];
  /** The names of the boxes of the blob. */
  boxes: string[];
}

const fail = (message: string): never => {
  throw new Error(`BlobStorage: ${message}`);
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
 * Reads the blob `name` of an app from its boxes, and checks them against
 * the header: every chunk but the last is full, the chunks hold `length`
 * bytes, and the app has no other box of the blob.
 *
 * @returns `undefined` when the app has no blob of this name
 */
export async function readBlob(
  algod: Algodv2,
  appId: bigint | number,
  name: string,
): Promise<BlobState | undefined> {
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
  const read = async (box: string) =>
    (await algod.getApplicationBoxByName(appId, encoder.encode(box)).do())
      .value;
  const header = decodeHeader(await read(meta));
  if (header.version !== 1) fail(`layout version ${header.version}`);

  const count = Math.ceil(header.length / header.chunkSize);
  if (boxes.length !== count + 1) {
    fail(`${boxes.length - 1} chunks for a length of ${header.length}`);
  }
  const data = new Uint8Array(header.length);
  const chunks: number[] = [];
  for (let at = 0; at < count; at += 32) {
    const batch = Array.from(
      { length: Math.min(32, count - at) },
      (_, i) => at + i,
    );
    const values = await Promise.all(
      batch.map((n) => read(decoder.decode(chunkBoxName(name, n)))),
    );
    values.forEach((value, i) => {
      const n = batch[i];
      const held = Math.min(
        header.chunkSize,
        header.length - n * header.chunkSize,
      );
      if (value.length !== held) {
        fail(`chunk ${n} is ${value.length} bytes, not ${held}`);
      }
      data.set(value, n * header.chunkSize);
      chunks.push(value.length);
    });
  }
  return { header, data, chunks, boxes };
}
