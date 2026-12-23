import type { Algodv2 } from "algosdk";
import { TransactionComposer } from "@algosdk/transaction-composer";
import type { MethodParams } from "@algosdk/transaction-composer";

/** The opcode budget of one app call, and of one top-up of it. */
const BUDGET = 700;
/** The box references of one transaction. */
const PER_TXN = 8;
/** The minimum fee of a transaction, in microAlgo. */
const MIN_FEE = 1000;

/** What one call costs, or the calls of one group together. */
export interface Cost {
  /**
   * The opcode budget that the call itself consumes: it is simulated with
   * budget to spare, so `ensureBudget` buys none.
   */
  opcodes: number;
  /** The boxes that the call touches. */
  boxes: number;
  /**
   * The box references that its group needs: one for each box, and more
   * for a box larger than 2,048 bytes.
   */
  references: number;
  /** The app calls that carry the references, 8 to a transaction. */
  txns: number;
  /**
   * The least fee, in microAlgo: the minimum fee for each of the app calls
   * and for each top-up of 700 opcodes past the budget that they bring.
   */
  fee: number;
}

/**
 * The transactions and the least fee of a call from what it consumes, or
 * of the `calls` of one group.
 */
export function price(opcodes: number, references: number, calls = 1) {
  const txns = Math.max(calls, Math.ceil(references / PER_TXN));
  const topUps = Math.max(0, Math.ceil((opcodes - BUDGET * txns) / BUDGET));
  return { txns, fee: MIN_FEE * (txns + topUps) };
}

/**
 * Simulates one method call with spare opcode budget and reports its cost
 * and the names of the boxes that it touches. Several calls are simulated
 * as one group, one after the other, and cost what they cost together.
 */
export async function simulate(
  algod: Algodv2,
  params: MethodParams<unknown> | MethodParams<unknown>[],
): Promise<{ cost: Cost; touched: string[] }> {
  const calls = Array.isArray(params) ? params : [params];
  const composer = new TransactionComposer({
    getSuggestedParams: () => algod.getTransactionParams().do(),
    populateAppCallResources: false,
  });
  for (const call of calls) composer.addMethodCall(call);
  const { simulateResponse } = await composer.simulate(algod, {
    allowUnnamedResources: true,
    allowMoreLogging: true,
    extraOpcodeBudget: 320_000,
    skipSignatures: true,
  });
  const group = simulateResponse.txnGroups[0];
  if (group.failureMessage) throw new Error(group.failureMessage);
  const boxes = new Map<string, string>();
  let extra = 0;
  for (const accessed of [
    group.unnamedResourcesAccessed,
    ...group.txnResults.map((txn) => txn.unnamedResourcesAccessed),
  ]) {
    for (const box of accessed?.boxes ?? []) {
      boxes.set(
        `${box.app}:${Buffer.from(box.name).toString("hex")}`,
        Buffer.from(box.name).toString("utf8"),
      );
    }
    extra += Number(accessed?.extraBoxRefs ?? 0);
  }
  const opcodes = Number(group.appBudgetConsumed ?? 0);
  const references = boxes.size + extra;
  return {
    cost: {
      opcodes,
      boxes: boxes.size,
      references,
      ...price(opcodes, references, calls.length),
    },
    touched: [...boxes.values()].sort(),
  };
}

/** The cost of one method call, or of several in one group. */
export async function measure(
  algod: Algodv2,
  params: MethodParams<unknown> | MethodParams<unknown>[],
): Promise<Cost> {
  return (await simulate(algod, params)).cost;
}
