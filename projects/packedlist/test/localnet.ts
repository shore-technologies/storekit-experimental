import { Localnet } from "@algosdk/localnet";
import { PackedListClient } from "../clients/packed-list/index.js";

/** The LocalNet on the usual ports: algod 4001, KMD 4002, Indexer 8980. */
export function createLocalnet() {
  return new Localnet();
}

const encoder = new TextEncoder();

/**
 * A new PackedList app of a new account, with `fund` microAlgo on the app
 * account for the deposit of its boxes.
 */
export async function deploy(localnet: Localnet, fund = 50_000_000n) {
  const creator = await localnet.generateAccount({ fund: fund + 20_000_000n });
  const { appClient, appId, appAddress } = await PackedListClient.create.bare({
    algod: localnet.algod,
    sender: creator,
    note: encoder.encode(`packed-list:${Date.now()}:${Math.random()}`),
  });
  await localnet.fundAccount(appAddress, fund);
  return { client: appClient, appId, appAddress, creator };
}
