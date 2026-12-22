import type { Algodv2 } from "algosdk";
import { TransactionComposer } from "@algosdk/transaction-composer";
import type { MethodParams } from "@algosdk/transaction-composer";
import { decodeMoves, encodeSlots, readList } from "../clients/layout.js";
import type { ListState } from "../clients/layout.js";
import { createLocalnet, deploy } from "./localnet.js";
import { ListModel } from "./model.js";

const encoder = new TextEncoder();

/** The records of a call as one byte string. */
export function concat(records: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(records.reduce((n, r) => n + r.length, 0));
  let at = 0;
  for (const record of records) {
    out.set(record, at);
    at += record.length;
  }
  return out;
}

/**
 * Sends a method call in a group with `noops` calls of `noop`. A transaction
 * holds 8 box references, so the calls of `noop` carry the references of a
 * call that touches more boxes. With `io`, each of them also carries 8
 * references to no box, which buy the I/O budget of boxes larger than
 * 2,048 bytes.
 */
export async function send<T>(
  algod: Algodv2,
  params: MethodParams<T>,
  noop: () => MethodParams<unknown>,
  noops = 0,
  io = false,
): Promise<T> {
  const composer = new TransactionComposer({
    getSuggestedParams: () => algod.getTransactionParams().do(),
  }).addMethodCall(params);
  for (let i = 0; i < noops; i++) {
    composer.addMethodCall({
      ...noop(),
      note: encoder.encode(`noop:${i}`),
      boxes: io
        ? Array.from({ length: 8 }, () => ({
            appIndex: 0,
            name: new Uint8Array(),
          }))
        : undefined,
    } as MethodParams<unknown>);
  }
  const { methodResults } = await composer.execute(algod);
  return methodResults[0].returnValue as T;
}

/**
 * A list `name` on a new app, with calls that keep a model of it and
 * compare the boxes of the list with the model after each.
 *
 * @param noops the calls of `noop` that ride with every call, for its box
 *   references
 * @param io whether they buy I/O budget for boxes larger than 2,048 bytes
 */
export async function openList(
  name: string,
  args: { max_box_size: bigint; value_size: bigint; value_schema?: string },
  noops = 0,
  io = false,
) {
  const localnet = createLocalnet();
  const { algod } = localnet;
  const { client, appId, appAddress, creator } = await deploy(localnet);
  const sender = creator;
  await client.call.create({
    args: { name, value_schema: "byte[]", ...args },
    sender,
  });
  const valueSize = Number(args.value_size);
  const model = new ListModel(
    Math.floor(Number(args.max_box_size) / valueSize),
  );
  const noop = () => client.params.noop({ sender });
  const call = <T>(params: MethodParams<T>, extra = noops) =>
    send(algod, params, noop, extra, io);

  let last: ListState | undefined;
  /** Reads the boxes of the list and compares them with the model. */
  const check = async () => {
    last = model.verify(await readList(algod, appId, name));
    return last;
  };
  const state = async () => last ?? (await check());
  const expected = (what: string, got: unknown, want: unknown) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      throw new Error(
        `${what} returned ${JSON.stringify(got)}, the model ${JSON.stringify(want)}`,
      );
    }
  };

  /** Appends records; `extra` calls of `noop` carry its box references. */
  const append = async (records: Uint8Array[], extra = noops) => {
    const high = await call(
      client.params.append({ args: { name, data: concat(records) }, sender }),
      extra,
    );
    expected("append", Number(high), model.append(records));
    await check();
    return Number(high);
  };

  const remove = async (index: number) => {
    const count = await call(
      client.params.remove({ args: { name, index: BigInt(index) }, sender }),
    );
    expected("remove", Number(count), model.remove(index));
    await check();
  };

  const insert = async (slots: number[], records: Uint8Array[]) => {
    await call(
      client.params.insert({
        args: { name, slots: encodeSlots(slots), data: concat(records) },
        sender,
      }),
    );
    model.insert(slots, records);
    await check();
  };

  const set = async (index: number, value: Uint8Array) => {
    await call(
      client.params.set({
        args: { name, index: BigInt(index), value },
        sender,
      }),
    );
    model.set(index, value);
    await check();
  };

  const trim = async (maxBoxes: number) => {
    const high = await call(
      client.params.trim({
        args: { name, max_boxes: BigInt(maxBoxes) },
        sender,
      }),
    );
    expected("trim", Number(high), model.trim(maxBoxes));
    await check();
    return Number(high);
  };

  /** Fills the named deleted slots from the end; returns the moves. */
  const compact = async (slots: number[]) => {
    const moves = decodeMoves(
      await call(
        client.params.compact({
          args: { name, slots: encodeSlots(slots) },
          sender,
        }),
      ),
    );
    expected("compact", moves, model.compact(slots));
    await check();
    return moves;
  };

  // The reads are sent like the writes, so that they have the box
  // references and the I/O budget of the calls of `noop`.
  const get = (index: number) =>
    call(client.params.get({ args: { name, index: BigInt(index) }, sender }));
  const isLive = (index: number) =>
    call(
      client.params.is_live({ args: { name, index: BigInt(index) }, sender }),
    );

  return {
    localnet,
    algod,
    client,
    appId,
    appAddress,
    creator,
    model,
    noop,
    call,
    check,
    state,
    append,
    remove,
    insert,
    set,
    trim,
    compact,
    get,
    isLive,
  };
}

/** A random number generator with a seed, so that a run can be repeated. */
export function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  /** An integer from `min` to `max`, both included. */
  const int = (min: number, max: number) =>
    min + Math.floor(next() * (max - min + 1));
  const bytes = (length: number) =>
    Uint8Array.from({ length }, () => int(0, 255));
  /** `n` of `items`, in a random order. */
  const pick = <T>(items: readonly T[], n: number): T[] => {
    const pool = [...items];
    const out: T[] = [];
    while (out.length < n && pool.length > 0) {
      out.push(...pool.splice(int(0, pool.length - 1), 1));
    }
    return out;
  };
  return { next, int, bytes, pick };
}
