import type { Algodv2 } from "algosdk";
import { TransactionComposer } from "@algosdk/transaction-composer";
import type { MethodParams } from "@algosdk/transaction-composer";
import {
  applyEngineOp,
  cloneEngineList,
  engineCallCost,
  engineDeposit,
  readEngineList,
} from "../clients/layout.js";
import type { EngineCall, EngineList } from "../clients/layout.js";
import type { ListEngineClient } from "../clients/listengine/index.js";
import { createLocalnet, deploy } from "./localnet.js";
import { simulate } from "./measure.js";

const encoder = new TextEncoder();

/** An account that signs: the creator of an app, or another. */
export type Sender = Awaited<ReturnType<typeof deploy>>["creator"];

let nonce = 0;

/** One call of the engine as a method call of the ListEngine contract. */
export function callParams(
  client: ListEngineClient,
  sender: Sender,
  name: string,
  call: EngineCall,
): MethodParams<unknown> {
  // Two equal calls in one round would be the same transaction.
  const common = {
    sender,
    note: encoder.encode(`list:${Date.now()}:${nonce++}`),
  };
  const { params } = client;
  switch (call.kind) {
    case "create":
      return params.create({
        args: {
          name,
          item_size: BigInt(call.itemSize),
          record_size: BigInt(call.recordSize),
          record_type: call.recordType,
        },
        ...common,
      });
    case "insert":
      return params.insert({
        args: {
          name,
          page: BigInt(call.page),
          fresh: call.fresh,
          offset: BigInt(call.offset),
          items: call.items,
          records: call.records,
        },
        ...common,
      });
    case "remove":
      return params.remove({
        args: {
          name,
          page: BigInt(call.page),
          offset: BigInt(call.offset),
          n: BigInt(call.n),
          ids: call.ids,
        },
        ...common,
      });
    case "set":
      return params.set({
        args: {
          name,
          page: BigInt(call.page),
          at: BigInt(call.at),
          data: call.data,
        },
        ...common,
      });
    case "move":
      return params.move({
        args: {
          name,
          from_page: BigInt(call.fromPage),
          from_offset: BigInt(call.fromOffset),
          n: BigInt(call.n),
          to_page: BigInt(call.toPage),
          to_fresh: call.toFresh,
          to_offset: BigInt(call.toOffset),
        },
        ...common,
      });
    case "drop":
      return params.drop({
        args: { name, max_boxes: BigInt(call.maxBoxes) },
        ...common,
      });
  }
}

/** A composer of a group on the LocalNet: it names the boxes of its calls. */
export function composer(algod: Algodv2) {
  return new TransactionComposer({
    getSuggestedParams: () => algod.getTransactionParams().do(),
  });
}

/**
 * Sends one call of the engine. The composer simulates the call first and
 * so finds its boxes and the fee of the budget that it buys. Returns what
 * the call returns: `drop` returns 1 or 0.
 */
export async function sendCall(
  client: ListEngineClient,
  algod: Algodv2,
  sender: Sender,
  name: string,
  call: EngineCall,
) {
  const { methodResults } = await composer(algod)
    .addMethodCall(callParams(client, sender, name, call))
    .execute(algod);
  return methodResults[0].returnValue;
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
 * A new ListEngine app and the model of its lists. Every call goes to the
 * contract and to the model, and after each, taken or rejected, the boxes
 * of the list and the minimum balance of the app are what the model says.
 */
export async function openEngine(fund = 50_000_000n) {
  const localnet = createLocalnet();
  const { algod } = localnet;
  const { client, appId, appAddress, creator } = await deploy(localnet, fund);
  const minBalance = async () =>
    (await algod.accountInformation(appAddress).do()).minBalance;
  const empty = await minBalance();

  const model = new Map<string, EngineList>();
  /** The boxes and the deposit on chain are those of the model. */
  const agree = async (stem: string) => {
    const onChain = await readEngineList(algod, appId, stem);
    const expected = model.get(stem) ?? null;
    if (!sameList(onChain, expected)) {
      throw new Error(`the boxes of "${stem}" differ from the model`);
    }
    const deposit = [...model].reduce(
      (sum, [name, list]) => sum + engineDeposit(name, list),
      0n,
    );
    const balance = await minBalance();
    if (balance !== empty + deposit) {
      throw new Error(
        `the minimum balance is ${balance}, the model says ${empty + deposit}`,
      );
    }
  };
  /**
   * The list after `call` by the model, and the boxes that the model says
   * the call touches. The model throws on a call that it rejects.
   */
  const after = (stem: string, call: EngineCall) => {
    const before = model.get(stem);
    return applyEngineOp(before ? cloneEngineList(before) : null, stem, call);
  };
  const keep = (stem: string, list: EngineList | null) => {
    if (list) model.set(stem, list);
    else model.delete(stem);
  };
  /** The model after a call that was sent in a group by hand. */
  const note = (stem: string, call: EngineCall) =>
    keep(stem, after(stem, call).list);
  /**
   * A call that the model and the contract both take. It touches the boxes
   * that the model names, and uses no more opcodes than the model says it
   * does at most. Returns what the call returns.
   */
  const run = async (stem: string, call: EngineCall, sender = creator) => {
    const before = model.get(stem) ?? null;
    const { list, boxes } = after(stem, call);
    const { cost, touched } = await simulate(
      algod,
      callParams(client, sender, stem, call),
    );
    const most = engineCallCost(before, call);
    if (cost.opcodes === 0 || cost.opcodes > most) {
      throw new Error(
        `${call.kind} used ${cost.opcodes} opcodes, the model says ${most} at most`,
      );
    }
    const named = [...boxes].sort();
    if (named.join() !== touched.join()) {
      throw new Error(
        `${call.kind} touched ${touched.join(", ")}; the model says ${named.join(", ")}`,
      );
    }
    const returned = await sendCall(client, algod, sender, stem, call);
    keep(stem, list);
    await agree(stem);
    return returned;
  };
  /**
   * A call that the model and the contract both reject, with `code`.
   * Nothing has changed after it.
   */
  const refused = async (stem: string, call: EngineCall, code: string) => {
    const outcome = async (send: () => unknown) => {
      try {
        await send();
      } catch (error) {
        return String(error);
      }
      return "taken";
    };
    const said = {
      model: await outcome(() => after(stem, call)),
      contract: await outcome(() =>
        sendCall(client, algod, creator, stem, call),
      ),
    };
    for (const [who, what] of Object.entries(said)) {
      if (!what.includes(code)) {
        throw new Error(
          `a ${call.kind} that should fail with ${code}: the ${who} says "${what}"`,
        );
      }
    }
    await agree(stem);
  };
  /**
   * A call that may be wrong: the contract takes it, or rejects it with the
   * error code of the model. Returns the code, or what the call returns.
   */
  const attempt = async (stem: string, call: EngineCall) => {
    let code = "";
    try {
      after(stem, call);
    } catch (error) {
      code = /ERR:[A-Z]+/.exec(String(error))?.[0] ?? "";
      if (!code) throw error;
    }
    if (code) {
      await refused(stem, call, code);
      return { code };
    }
    return { code, returned: await run(stem, call) };
  };
  /** What an account pays for a call: its fee and those of its budget. */
  const paid = async (call: () => Promise<unknown>, sender = creator) => {
    const amount = async () =>
      (await algod.accountInformation(sender.address.toString()).do()).amount;
    const before = await amount();
    await call();
    return before - (await amount());
  };
  /** The names of the boxes of the app. */
  const boxNames = async () =>
    (await algod.getApplicationBoxes(appId).do()).boxes
      .map(({ name }) => new TextDecoder().decode(name))
      .sort();
  /**
   * Drops every list of the model. The app then has no box, and its
   * minimum balance is what it was before the first list.
   */
  const teardown = async () => {
    for (const stem of [...model.keys()]) {
      while ((await run(stem, { kind: "drop", maxBoxes: 6 })) !== 0n);
    }
    const left = await boxNames();
    if (left.length > 0) throw new Error(`boxes are left: ${left.join(", ")}`);
    const balance = await minBalance();
    if (balance !== empty) {
      throw new Error(`the minimum balance is ${balance}, it was ${empty}`);
    }
  };

  return {
    localnet,
    algod,
    client,
    appId,
    appAddress,
    creator,
    model,
    empty,
    minBalance,
    agree,
    note,
    run,
    refused,
    attempt,
    paid,
    boxNames,
    teardown,
  };
}

/** Whether two lists hold the same pages and the same slots. */
export function sameList(a: EngineList | null, b: EngineList | null): boolean {
  if (!a || !b) return a === b;
  const bytes = (x: Uint8Array, y: Uint8Array | undefined) =>
    y !== undefined && x.length === y.length && x.every((v, i) => v === y[i]);
  return (
    a.itemSize === b.itemSize &&
    a.recordSize === b.recordSize &&
    a.perBox === b.perBox &&
    a.recordType === b.recordType &&
    a.dropping === b.dropping &&
    a.high === b.high &&
    a.nextPageId === b.nextPageId &&
    a.pages.length === b.pages.length &&
    a.pages.every(
      (page, i) =>
        page.id === b.pages[i].id && bytes(page.items, b.pages[i].items),
    ) &&
    a.slots.size === b.slots.size &&
    [...a.slots].every(([id, record]) => bytes(record, b.slots.get(id)))
  );
}

/** A random number generator that repeats for a seed (mulberry32). */
export function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  /** A whole number from 0 to `max`, both included. */
  return (max: number) => Math.floor(next() * (max + 1));
}
