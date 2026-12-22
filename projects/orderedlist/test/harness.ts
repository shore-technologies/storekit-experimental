import type { Algodv2 } from "algosdk";
import { TransactionComposer } from "@algosdk/transaction-composer";
import type { MethodParams } from "@algosdk/transaction-composer";
import {
  decodeIds,
  encodeIds,
  encodeRun,
  readList,
  touched,
} from "../clients/layout.js";
import type { Call, ListState, Touched } from "../clients/layout.js";
import { createLocalnet, deploy, deployFixed } from "./localnet.js";
import { simulateReturn } from "./measure.js";
import { ListModel } from "./model.js";

const encoder = new TextEncoder();
/** The box references of one transaction. */
const PER_TXN = 8;

/**
 * Sends a method call with the box references of `boxes` and no others: the
 * call fails when it touches a box that is not named. References past the
 * eighth ride on `noop` calls of the same group.
 */
export async function sendWith<T>(
  algod: Algodv2,
  params: MethodParams<T>,
  { boxes, references }: Touched,
  noop: (params: Partial<MethodParams<unknown>>) => MethodParams<unknown>,
): Promise<T> {
  const refs = boxes.map((box) => ({
    appIndex: 0,
    name: encoder.encode(box),
  }));
  // A reference to no box buys I/O budget for a box larger than 2,048 bytes.
  while (refs.length < references) {
    refs.push({ appIndex: 0, name: new Uint8Array() });
  }
  const composer = new TransactionComposer({
    getSuggestedParams: () => algod.getTransactionParams().do(),
    populateAppCallResources: false,
  }).addMethodCall({ ...params, boxes: refs.slice(0, PER_TXN) });
  for (let at = PER_TXN; at < refs.length; at += PER_TXN) {
    composer.addMethodCall(
      noop({
        boxes: refs.slice(at, at + PER_TXN),
        note: encoder.encode(`noop:${at}`),
      }),
    );
  }
  const { methodResults } = await composer.execute(algod);
  return methodResults[0].returnValue as T;
}

/**
 * A list `name` on a new app, with calls that keep a model of it. Every
 * call that changes the list names the boxes that `touched` predicts and no
 * others, and compares the boxes of the list with the model after.
 */
export async function openList(
  name: string,
  args: { size_hint: bigint; id_width: bigint; record_type?: string },
) {
  const localnet = createLocalnet();
  const { algod } = localnet;
  const { client, appId, appAddress, creator } = await deploy(localnet);
  const sender = creator;
  await client.call.create({
    args: { name, record_type: "byte[]", ...args },
    sender,
  });
  const model = new ListModel();
  const idWidth = Number(args.id_width);
  const noop = (params: Partial<MethodParams<unknown>>) =>
    ({ ...client.params.noop({ sender }), ...params }) as MethodParams<unknown>;

  let last: ListState | undefined;
  /** Reads the boxes of the list and compares them with the model. */
  const check = async () => {
    last = model.verify(await readList(algod, appId, name));
    return last;
  };
  const state = async () => last ?? (await check());
  /**
   * `big` calls buy more than 100 budget top-ups, which is all that the
   * composer allows for when it works out the fee, so they pay a set fee.
   */
  const send = async <T>(params: MethodParams<T>, call: Call, big = false) =>
    sendWith(
      algod,
      big ? { ...params, staticFee: 300_000n } : params,
      touched(name, await state(), call),
      noop,
    );

  /** Inserts records before `pos`; the first take the free ids of `reuse`. */
  const insert = async (
    pos: number,
    records: Uint8Array[],
    reuse: number[] = [],
  ) => {
    const returned = await send(
      client.params.insert({
        args: {
          name,
          pos: BigInt(pos),
          records: encodeRun(records),
          reuse: encodeIds(reuse, idWidth),
        },
        sender,
      }),
      {
        op: "insert",
        pos,
        lengths: records.map((record) => record.length),
        reuse,
      },
      records.length > 350,
    );
    const ids = decodeIds(returned, idWidth);
    model.insert(pos, records, ids);
    await check();
    return ids;
  };

  const remove = async (pos: number, n: number) => {
    const count = await send(
      client.params.remove({
        args: { name, pos: BigInt(pos), n: BigInt(n) },
        sender,
      }),
      { op: "remove", pos, n },
      n > 250,
    );
    const ids = model.remove(pos, n);
    await check();
    if (Number(count) !== model.count) {
      throw new Error(`remove returned ${count}, the model has ${model.count}`);
    }
    return ids;
  };

  /** Removes the record of `id`, which is at `pos`. */
  const removeId = async (id: number, pos: number) => {
    await send(
      client.params.remove_id({
        args: { name, id: BigInt(id), pos: BigInt(pos) },
        sender,
      }),
      { op: "remove", pos, n: 1 },
    );
    model.remove(pos, 1);
    await check();
  };

  const move = async (from: number, to: number, n: number) => {
    await send(
      client.params.move({
        args: { name, from: BigInt(from), to: BigInt(to), n: BigInt(n) },
        sender,
      }),
      { op: "move", from, to, n },
    );
    model.move(from, to, n);
    await check();
  };

  const set = async (id: number, record: Uint8Array) => {
    await send(
      client.params.set({ args: { name, id: BigInt(id), record }, sender }),
      { op: "set", id, length: record.length },
    );
    model.set(id, record);
    await check();
  };

  // The reads are simulated without the limit of 1,024 bytes on the logs of
  // a call, so that they return a record of any size.
  const get = (id: number) =>
    simulateReturn(
      algod,
      client.params.get({ args: { name, id: BigInt(id) }, sender }),
    );
  const idAt = async (pos: number) =>
    Number(
      await simulateReturn(
        algod,
        client.params.id_at({ args: { name, pos: BigInt(pos) }, sender }),
      ),
    );
  const getAt = (pos: number) =>
    simulateReturn(
      algod,
      client.params.get_at({ args: { name, pos: BigInt(pos) }, sender }),
    );
  const firstFree = async (slotBox: number) =>
    Number(
      await simulateReturn(
        algod,
        client.params.first_free({
          args: { name, slot_box: BigInt(slotBox) },
          sender,
        }),
      ),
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
    check,
    state,
    insert,
    remove,
    removeId,
    move,
    set,
    get,
    idAt,
    getAt,
    firstFree,
  };
}

/** A fixed-size list on a new app, checked against the shared list model. */
export async function openFixedList(
  name: string,
  args: { record_size: bigint; id_width: bigint; record_type?: string },
) {
  const localnet = createLocalnet();
  const { algod } = localnet;
  const { client, appId, appAddress, creator } = await deployFixed(localnet);
  const sender = creator;
  await client.call.create({
    args: { name, record_type: "byte[]", ...args },
    sender,
  });
  const model = new ListModel();
  const idWidth = Number(args.id_width);
  const noop = (params: Partial<MethodParams<unknown>>) =>
    ({ ...client.params.noop({ sender }), ...params }) as MethodParams<unknown>;

  let last: ListState | undefined;
  const check = async () => {
    last = model.verify(await readList(algod, appId, name));
    return last;
  };

  const send = async <T>(params: MethodParams<T>, call: Call): Promise<T> => {
    const state = last ?? (await check());
    return sendWith(algod, params, touched(name, state, call), noop);
  };

  const insert = async (
    pos: number,
    records: Uint8Array[],
    reuse: number[] = [],
  ) => {
    const recordSize = Number(args.record_size);
    if (records.some((record) => record.length !== recordSize)) {
      throw new RangeError(`each record must be ${recordSize} bytes`);
    }
    const data = new Uint8Array(records.length * recordSize);
    records.forEach((record, i) => data.set(record, i * recordSize));
    const returned = await send(
      client.params.insert({
        args: {
          name,
          pos: BigInt(pos),
          records: data,
          reuse: encodeIds(reuse, idWidth),
        },
        sender,
      }),
      { op: "insert", pos, lengths: records.map(() => recordSize), reuse },
    );
    const ids = decodeIds(returned, idWidth);
    model.insert(pos, records, ids);
    await check();
    return ids;
  };

  const remove = async (pos: number, n: number) => {
    const result = await send(
      client.params.remove({
        args: { name, pos: BigInt(pos), n: BigInt(n) },
        sender,
      }),
      { op: "remove", pos, n },
    );
    model.remove(pos, n);
    await check();
    return Number(result);
  };

  const move = async (from: number, to: number, n: number) => {
    await send(
      client.params.move({
        args: { name, from: BigInt(from), to: BigInt(to), n: BigInt(n) },
        sender,
      }),
      { op: "move", from, to, n },
    );
    model.move(from, to, n);
    await check();
  };

  const set = async (id: number, record: Uint8Array) => {
    await send(
      client.params.set({ args: { name, id: BigInt(id), record }, sender }),
      { op: "set", id, length: record.length },
    );
    model.set(id, record);
    await check();
  };

  const drop = async (maxBoxes: number) => {
    const state = last ?? (await check());
    const pages = state.header.pages.map(({ pageId }) => pageId);
    let pageCount = pages.length;
    let slotHigh = state.header.slotHigh;
    let rest = 1;
    while (rest > 0) {
      let left = maxBoxes;
      const pagesBefore = pageCount;
      const boxes = [`q_${name}.meta`];
      while (left > 0 && pageCount > 0) {
        boxes.push(`q_${name}.order[${pages[pageCount - 1]}]`);
        pageCount -= 1;
        left -= 1;
      }
      while (left > 0 && slotHigh > 0) {
        const slotBox = Math.floor((slotHigh - 1) / state.header.slotsPerBox);
        boxes.push(`q_${name}.slots[${slotBox}]`);
        slotHigh = slotBox * state.header.slotsPerBox;
        left -= 1;
      }
      const metaSize = state.header.dirOffset + 4 * pagesBefore;
      rest = Number(
        await sendWith(
          algod,
          client.params.drop({
            args: { name, max_boxes: BigInt(maxBoxes) },
            sender,
          }),
          {
            boxes,
            references: Math.ceil(metaSize / 2048) + boxes.length - 1,
          },
          noop,
        ),
      );
    }
    return rest;
  };

  const get = (id: number) =>
    simulateReturn(
      algod,
      client.params.get({ args: { name, id: BigInt(id) }, sender }),
    );
  const idAt = async (pos: number) =>
    Number(
      await simulateReturn(
        algod,
        client.params.id_at({ args: { name, pos: BigInt(pos) }, sender }),
      ),
    );
  const getAt = (pos: number) =>
    simulateReturn(
      algod,
      client.params.get_at({ args: { name, pos: BigInt(pos) }, sender }),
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
    check,
    insert,
    remove,
    move,
    set,
    drop,
    get,
    idAt,
    getAt,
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
  return { next, int, bytes };
}
