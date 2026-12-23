import { Localnet } from "@algosdk/localnet";
import { BearReaderClient } from "../clients/reader/index.js";
import { SchemaHostClient } from "../clients/schema-host/index.js";

/** The LocalNet on the usual ports: algod 4001, KMD 4002, Indexer 8980. */
export function createLocalnet() {
  return new Localnet();
}

const encoder = new TextEncoder();

/** An account that signs: the creator of an app, or another. */
export type Sender = Awaited<ReturnType<Localnet["generateAccount"]>>;

/**
 * A new SchemaHost app of a new account, with `fund` microAlgo on the app
 * account for the deposit of its boxes.
 */
export async function deployHost(localnet: Localnet, fund = 50_000_000n) {
  const creator = await localnet.generateAccount({ fund: fund + 20_000_000n });
  const { appClient, appId, appAddress } = await SchemaHostClient.create.bare({
    algod: localnet.algod,
    sender: creator,
    note: encoder.encode(`schema-host:${Date.now()}:${Math.random()}`),
  });
  await localnet.fundAccount(appAddress, fund);
  return { client: appClient, appId, appAddress, creator };
}

/** A new BearReader app of `sender`. It holds nothing, so it needs no funds. */
export async function deployReader(localnet: Localnet, sender: Sender) {
  const { appClient, appId } = await BearReaderClient.create.bare({
    algod: localnet.algod,
    sender,
    note: encoder.encode(`bear-reader:${Date.now()}:${Math.random()}`),
  });
  return { reader: appClient, readerId: appId };
}
