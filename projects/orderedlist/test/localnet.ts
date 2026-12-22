import { Localnet } from "@algosdk/localnet";
import { FixedOrderedListClient } from "../clients/fixed-ordered-list/index.js";
import { OrderedListClient } from "../clients/ordered-list/index.js";

/** The LocalNet on the usual ports: algod 4001, KMD 4002, Indexer 8980. */
export function createLocalnet() {
  return new Localnet();
}

const encoder = new TextEncoder();

/**
 * A new OrderedList app of a new account, with `fund` microAlgo on the app
 * account for the deposit of its boxes.
 */
export async function deploy(localnet: Localnet, fund = 50_000_000n) {
  const creator = await localnet.generateAccount({ fund: fund + 20_000_000n });
  const { appClient, appId, appAddress } = await OrderedListClient.create.bare({
    algod: localnet.algod,
    sender: creator,
    note: encoder.encode(`ordered-list:${Date.now()}:${Math.random()}`),
  });
  await localnet.fundAccount(appAddress, fund);
  return { client: appClient, appId, appAddress, creator };
}

/** A new FixedOrderedList app of a new account. */
export async function deployFixed(localnet: Localnet, fund = 50_000_000n) {
  const creator = await localnet.generateAccount({ fund: fund + 20_000_000n });
  const { appClient, appId, appAddress } =
    await FixedOrderedListClient.create.bare({
      algod: localnet.algod,
      sender: creator,
      note: encoder.encode(`fixed-ordered-list:${Date.now()}:${Math.random()}`),
    });
  await localnet.fundAccount(appAddress, fund);
  return { client: appClient, appId, appAddress, creator };
}
