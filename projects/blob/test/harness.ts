import type { Algodv2 } from "algosdk";
import { TransactionComposer } from "@algosdk/transaction-composer";
import type { MethodParams } from "@algosdk/transaction-composer";
import { readBlob } from "../clients/layout.js";
import { createLocalnet, deploy } from "./localnet.js";

const encoder = new TextEncoder();

/**
 * The calls of `noop` that ride with a call: `free` of them carry the box
 * references of a call that touches more than 8 boxes, and each of `io`
 * carries 8 references to no box, which buy the I/O budget of chunks larger
 * than 2,048 bytes. A chunk of 32,768 bytes needs 16 references' worth.
 */
export interface Riders {
  free: number;
  io: number;
}

/** A group of a method call and its riders. */
export function group<T>(
  algod: Algodv2,
  params: MethodParams<T>,
  noop: () => MethodParams<unknown>,
  riders: Riders,
) {
  const composer = new TransactionComposer({
    getSuggestedParams: () => algod.getTransactionParams().do(),
  }).addMethodCall(params);
  for (let i = 0; i < riders.free + riders.io; i++) {
    composer.addMethodCall({
      ...noop(),
      note: encoder.encode(`noop:${i}`),
      boxes:
        i < riders.io
          ? Array.from({ length: 8 }, () => ({
              appIndex: 0,
              name: new Uint8Array(),
            }))
          : undefined,
    } as MethodParams<unknown>);
  }
  return composer;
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

/**
 * A blob `name` on a new app, with calls that keep a copy of its bytes and
 * compare the chunks of the blob with the copy after each.
 */
export async function openBlob(
  name: string,
  chunkSize: number,
  riders: Riders,
  fund?: bigint,
) {
  const localnet = createLocalnet();
  const { algod } = localnet;
  const { client, appId, appAddress, creator } = await deploy(localnet, fund);
  const sender = creator;
  await client.call.create({
    args: { name, chunk_size: BigInt(chunkSize) },
    sender,
  });
  let copy: Uint8Array = new Uint8Array();
  const noop = () => client.params.noop({ sender });
  const call = async <T>(params: MethodParams<T>) => {
    const { methodResults } = await group(algod, params, noop, riders).execute(
      algod,
    );
    return methodResults[0].returnValue as T;
  };
  const expected = (what: string, got: unknown, want: unknown) => {
    if (got !== want) {
      throw new Error(`${what} returned ${got}, the copy says ${want}`);
    }
  };

  /** Reads the chunks of the blob and compares them with the copy. */
  const check = async () => {
    const state = await readBlob(algod, appId, name);
    if (!state) throw new Error("the blob has no boxes");
    if (
      state.data.length !== copy.length ||
      state.data.some((byte, i) => byte !== copy[i])
    ) {
      throw new Error("the bytes of the blob differ from the copy");
    }
    return state;
  };

  const append = async (data: Uint8Array) => {
    const length = await call(
      client.params.append({ args: { name, data }, sender }),
    );
    copy = concat([copy, data]);
    expected("append", Number(length), copy.length);
    await check();
  };

  /** Appends four parts in one call. */
  const appendMany = async (parts: Uint8Array[]) => {
    const length = await call(
      client.params.append_many({
        args: {
          name,
          part1: parts[0],
          part2: parts[1],
          part3: parts[2],
          part4: parts[3],
        },
        sender,
      }),
    );
    copy = concat([copy, ...parts]);
    expected("append_many", Number(length), copy.length);
    await check();
  };

  const write = async (offset: number, data: Uint8Array) => {
    await call(
      client.params.write({
        args: { name, offset: BigInt(offset), data },
        sender,
      }),
    );
    copy.set(data, offset);
    await check();
  };

  /** One call of `truncate`; returns the length that the blob has reached. */
  const truncate = async (length: number, maxBoxes: number) => {
    const reached = Number(
      await call(
        client.params.truncate({
          args: { name, length: BigInt(length), max_boxes: BigInt(maxBoxes) },
          sender,
        }),
      ),
    );
    // A call takes chunks from the end: a whole one, or the part of the
    // last one that is past the new length.
    let end = copy.length;
    for (let left = maxBoxes; end > length && left > 0; left--) {
      const base = Math.floor((end - 1) / chunkSize) * chunkSize;
      end = length <= base ? base : length;
    }
    copy = copy.slice(0, end);
    expected("truncate", reached, end);
    await check();
    return reached;
  };

  /**
   * The bytes that `read` returns. The call is simulated without the limit
   * of 1,024 bytes on the logs of a call.
   */
  const read = async (offset: number, length: number) => {
    const { methodResults } = await group(
      algod,
      client.params.read({
        args: { name, offset: BigInt(offset), length: BigInt(length) },
        sender,
      }),
      noop,
      riders,
    ).simulate(algod, {
      allowMoreLogging: true,
      allowUnnamedResources: true,
      skipSignatures: true,
    });
    return methodResults[0].returnValue as Uint8Array;
  };

  return {
    localnet,
    algod,
    client,
    appId,
    appAddress,
    creator,
    call,
    check,
    copy: () => copy,
    append,
    appendMany,
    write,
    truncate,
    read,
  };
}

/** `length` bytes that depend on `seed`. */
export function bytes(seed: number, length: number): Uint8Array {
  return Uint8Array.from(
    { length },
    (_, i) => (seed * 131 + i * 7 + (i >> 8) * 13 + 1) & 0xff,
  );
}
