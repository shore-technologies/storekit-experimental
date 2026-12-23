import { createHash } from "node:crypto";
import algosdk from "algosdk";
import type { Algodv2 } from "algosdk";
import { TransactionComposer } from "@algosdk/transaction-composer";
import type { SchemaHostClient } from "../clients/schema-host/index.js";
import { createLocalnet, deployHost } from "./localnet.js";
import type { Sender } from "./localnet.js";

const encoder = new TextEncoder();

/** The largest chunk of a document that one call takes, in bytes. */
export const CHUNK = 1800;
/** The largest document, in bytes: the largest box. */
export const MAX_DOCUMENT = 32_768;
/** The bytes of boxes that one box reference lets a group read or write. */
export const BYTES_PER_REFERENCE = 2048;
/** The references that one app call carries. */
export const REFERENCES_PER_CALL = 8;
/** The transactions of one group. */
const GROUP = 16;

let nonce = 0;

/** A note of its own: two equal calls in one round would be one transaction. */
export function note(): Uint8Array {
  return encoder.encode(`schema:${Date.now()}:${nonce++}`);
}

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function sha256(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(bytes).digest());
}

/** `length` bytes that follow from `seed`, and repeat only after 251. */
export function pattern(length: number, seed = 0): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * 7 + seed) % 251);
}

/** The box of the schema document `hash`. */
export const documentBox = (hash: Uint8Array) =>
  concat([encoder.encode("d_"), hash]);
/** The box of the version tag `tag`. */
export const tagBox = (tag: string) => encoder.encode(`v_${tag}`);
/** The box of the field `path`. */
export const fieldBox = (path: string) => encoder.encode(`o_${path}`);

/** A `Bear` of the reader, `(uint64,string)`, as the ARC-4 bytes of its box. */
const BEAR = algosdk.ABIType.from("(uint64,string)");
export function encodeBear(count: bigint, species: string): Uint8Array {
  return BEAR.encode([count, species]);
}
export function decodeBear(bytes: Uint8Array) {
  const [count, species] = BEAR.decode(bytes) as [bigint, string];
  return { count, species };
}

/**
 * The box references of a call that reads or writes the box `name` of the
 * app `app` when the box is `size` bytes: the box, and an empty reference
 * for each further 2,048 bytes. `app` is 0 for the app that is called.
 */
export function references(
  app: bigint | number,
  name: Uint8Array,
  size = 0,
): algosdk.BoxReference[] {
  const extra = Math.max(0, Math.ceil(size / BYTES_PER_REFERENCE) - 1);
  return [
    { appIndex: app, name },
    ...Array.from({ length: extra }, () => ({
      appIndex: 0,
      name: new Uint8Array(),
    })),
  ];
}

/**
 * A composer of a group on the LocalNet. It simulates the group first and
 * adds the references that the calls did not list.
 */
export function composer(algod: Algodv2) {
  return new TransactionComposer({
    getSuggestedParams: () => algod.getTransactionParams().do(),
  });
}

/**
 * A composer that sends a group with the references that its calls list
 * and no others, so that a test shows what a caller has to list.
 */
export function exact(algod: Algodv2) {
  return new TransactionComposer({
    getSuggestedParams: () => algod.getTransactionParams().do(),
    populateAppCallResources: false,
  });
}

/** The bytes of a box, or null when the app has no box of that name. */
export async function readBox(
  algod: Algodv2,
  appId: bigint,
  name: Uint8Array,
): Promise<Uint8Array | null> {
  const { boxes } = await algod.getApplicationBoxes(appId).do();
  const wanted = Buffer.from(name).toString("hex");
  if (!boxes.some((box) => Buffer.from(box.name).toString("hex") === wanted)) {
    return null;
  }
  return (await algod.getApplicationBoxByName(appId, name).do()).value;
}

/** The names of the boxes of an app, as hex, sorted. */
export async function boxNames(algod: Algodv2, appId: bigint) {
  const { boxes } = await algod.getApplicationBoxes(appId).do();
  return boxes.map((box) => Buffer.from(box.name).toString("hex")).sort();
}

/** `bytes` in pieces of at most `size` bytes. */
export function chunks(bytes: Uint8Array, size = CHUNK): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += size) {
    out.push(bytes.slice(at, at + size));
  }
  return out;
}

/**
 * Publishes `document` as the schema document `hash`: `set_schema` with
 * the first chunk and `append_schema` with each of the others, as many
 * calls to a group as a group takes. Returns the number of calls.
 *
 * A group reads and writes 2,048 bytes of boxes for each box reference of
 * its calls, and a call carries eight. So one call grows a document to
 * 16,384 bytes and no further, and a group that goes past them has two
 * calls or more: the last group never has one call alone.
 */
export async function publish(
  algod: Algodv2,
  client: SchemaHostClient,
  sender: Sender,
  hash: Uint8Array,
  document: Uint8Array,
): Promise<number> {
  const parts = chunks(document);
  const groups: Uint8Array[][] = [];
  for (let at = 0; at < parts.length; at += GROUP) {
    groups.push(parts.slice(at, at + GROUP));
  }
  const last = groups[groups.length - 1];
  if (groups.length > 1 && last.length === 1) {
    last.unshift(groups[groups.length - 2].pop()!);
  }

  const boxes = references(0, documentBox(hash));
  let first = true;
  for (const group of groups) {
    const calls = composer(algod);
    for (const part of group) {
      const common = { boxes, sender, note: note() };
      calls.addMethodCall(
        first
          ? client.params.set_schema({
              args: { hash, document: part },
              ...common,
            })
          : client.params.append_schema({
              args: { hash, chunk: part },
              ...common,
            }),
      );
      first = false;
    }
    await calls.execute(algod);
  }
  return parts.length;
}

/**
 * Writes the field `path`: `set_bytes` with the first chunk and
 * `append_bytes` with each of the others, a call at a time. For a field of
 * at most 16,384 bytes, which is what one call can write.
 */
export async function writeField(
  client: SchemaHostClient,
  sender: Sender,
  path: string,
  value: Uint8Array,
): Promise<void> {
  const [head, ...rest] = chunks(value);
  await client.call.set_bytes({
    args: { path, value: head ?? new Uint8Array() },
    sender,
    note: note(),
  });
  for (const part of rest) {
    await client.call.append_bytes({
      args: { path, value: part },
      sender,
      note: note(),
    });
  }
}

/**
 * A new SchemaHost app with funds for its boxes, its creator, and a second
 * account that is not its creator.
 */
export async function openHost(fund = 50_000_000n) {
  const localnet = createLocalnet();
  const { algod } = localnet;
  const host = await deployHost(localnet, fund);
  const other = await localnet.generateAccount({ fund: 10_000_000n });
  /** Gives the host a name, and a type that takes schema documents. */
  const name = async (type = "schema-object") => {
    await host.client.call.set_contract_name({
      args: { name: encoder.encode(`schema-${Date.now()}`) },
      sender: host.creator,
      note: note(),
    });
    await host.client.call.set_contract_type({
      args: { contract_type: encoder.encode(type) },
      sender: host.creator,
      note: note(),
    });
  };
  return { localnet, algod, ...host, other, name };
}
