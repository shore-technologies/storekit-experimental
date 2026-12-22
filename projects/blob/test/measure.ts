import type { Algodv2 } from "algosdk";
import { TransactionComposer } from "@algosdk/transaction-composer";
import type { MethodParams } from "@algosdk/transaction-composer";

/** The opcode budget of one app call, and of one top-up of it. */
const BUDGET = 700;
/** The box references of one transaction. */
const PER_TXN = 8;
/** The minimum fee of a transaction, in microAlgo. */
const MIN_FEE = 1000;

/** What one call costs. */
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

/** The transactions and the least fee of a call from what it consumes. */
export function price(opcodes: number, references: number) {
  const txns = Math.max(1, Math.ceil(references / PER_TXN));
  const topUps = Math.max(0, Math.ceil((opcodes - BUDGET * txns) / BUDGET));
  return { txns, fee: MIN_FEE * (txns + topUps) };
}

/** Simulates one method call with spare opcode budget and reports its cost. */
export async function measure(
  algod: Algodv2,
  params: MethodParams<unknown>,
): Promise<Cost> {
  const composer = new TransactionComposer({
    getSuggestedParams: () => algod.getTransactionParams().do(),
    populateAppCallResources: false,
  }).addMethodCall(params);
  const { simulateResponse } = await composer.simulate(algod, {
    allowUnnamedResources: true,
    allowMoreLogging: true,
    extraOpcodeBudget: 320_000,
    skipSignatures: true,
  });
  const group = simulateResponse.txnGroups[0];
  const boxes = new Set<string>();
  let extra = 0;
  for (const accessed of [
    group.unnamedResourcesAccessed,
    ...group.txnResults.map((txn) => txn.unnamedResourcesAccessed),
  ]) {
    for (const box of accessed?.boxes ?? []) {
      boxes.add(`${box.app}:${Buffer.from(box.name).toString("hex")}`);
    }
    extra += Number(accessed?.extraBoxRefs ?? 0);
  }
  const opcodes = Number(group.appBudgetConsumed ?? 0);
  const references = boxes.size + extra;
  return {
    opcodes,
    boxes: boxes.size,
    references,
    ...price(opcodes, references),
  };
}

/**
 * The return value of a method call that is simulated with no limit on its
 * logs: a call on chain returns at most 1,018 bytes of a record.
 */
export async function simulateReturn<T>(
  algod: Algodv2,
  params: MethodParams<T>,
): Promise<T> {
  const composer = new TransactionComposer({
    getSuggestedParams: () => algod.getTransactionParams().do(),
  }).addMethodCall(params);
  const { methodResults } = await composer.simulate(algod, {
    allowUnnamedResources: true,
    allowMoreLogging: true,
    extraOpcodeBudget: 320_000,
    skipSignatures: true,
  });
  return methodResults[0].returnValue as T;
}
