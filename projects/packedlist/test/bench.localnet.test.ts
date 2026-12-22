/**
 * What the calls of PackedList cost, beside the same calls of Superbox 2.x,
 * on a LocalNet (algod 4001, KMD 4002):
 *
 *   npx vitest run test/bench.localnet.test.ts
 *
 * The figures are printed; the research note and the README quote them.
 * Superbox 2.x is deployed from the ARC-56 file that `projects/superbox`
 * has committed, and the part that measures it is skipped when the file is
 * not there.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ARC56AppClient } from "@algosdk/app-client";
import { TransactionComposer } from "@algosdk/transaction-composer";
import type {
  ARC56Contract,
  MethodParams,
} from "@algosdk/transaction-composer";
import { describe, expect, test } from "vitest";
import { encodeSlots, readList } from "../clients/layout.js";
import { concat } from "./harness.js";
import { createLocalnet, deploy } from "./localnet.js";
import { measure } from "./measure.js";
import type { Cost } from "./measure.js";

const TIMEOUT = { timeout: 3_600_000 };
const encoder = new TextEncoder();

/** A list of `count` records of `size` bytes on a new app. */
async function build(
  count: number,
  size: number,
  boxSize: number,
  measureLoad = false,
) {
  const name = "bench";
  const localnet = createLocalnet();
  const { algod } = localnet;
  const fund = BigInt(Math.ceil(count * size * 400 * 1.2)) + 20_000_000n;
  const { client, appId, appAddress, creator } = await deploy(localnet, fund);
  const sender = creator;
  const minBalance = async () =>
    Number((await algod.accountInformation(appAddress).do()).minBalance);
  await client.call.create({
    args: {
      name,
      max_box_size: BigInt(boxSize),
      value_size: BigInt(size),
      value_schema: "",
    },
    sender,
  });
  const header = await minBalance();
  /** Sends a call; the composer names its boxes. */
  const send = (params: MethodParams<unknown>) =>
    new TransactionComposer({
      getSuggestedParams: () => algod.getTransactionParams().do(),
    })
      .addMethodCall(params)
      .execute(algod);
  // An append is one argument of 4,094 bytes at most, and 7 data boxes
  // and the header are the 8 box references of one transaction.
  const full = Math.floor(boxSize / size) * size;
  const run = Math.max(1, Math.floor(Math.min(4000, 7 * full) / size));
  const load: Cost = { opcodes: 0, boxes: 0, references: 0, txns: 0, fee: 0 };
  for (let at = 0; at < count; at += run) {
    const n = Math.min(run, count - at);
    const data = concat(
      Array.from({ length: n }, (_, i) =>
        new Uint8Array(size).fill((at + i) & 0xff),
      ),
    );
    const params = client.params.append({ args: { name, data }, sender });
    if (measureLoad) {
      const cost = await measure(algod, params);
      load.opcodes += cost.opcodes;
      load.boxes += cost.boxes;
      load.references += cost.references;
      load.txns += cost.txns;
      load.fee += cost.fee;
    }
    await send(params);
  }
  return { name, algod, client, appId, sender, minBalance, header, send, load };
}

/** The ARC-56 file of Superbox 2.x, as `projects/superbox` has committed it. */
const SUPERBOX = fileURLToPath(
  new URL(
    "../../superbox/smart_contracts/artifacts/superbox/Superbox.arc56.json",
    import.meta.url,
  ),
);

/** `n` records of 8 bytes. */
const records = (n: number) =>
  concat(Array.from({ length: n }, (_, i) => new Uint8Array(8).fill(i + 1)));

describe("the cost of Superbox 2.x", () => {
  test.skipIf(!existsSync(SUPERBOX))(
    "append, read and delete with 1, 10 and 100 data boxes",
    TIMEOUT,
    async () => {
      const localnet = createLocalnet();
      const { algod } = localnet;
      const arc56 = JSON.parse(readFileSync(SUPERBOX, "utf8")) as ARC56Contract;
      const sender = await localnet.generateAccount({ fund: 100_000_000n });
      const { appId, appAddress } = await ARC56AppClient.bareCreate({
        arc56,
        algod,
        sender,
        note: encoder.encode(`superbox:${Date.now()}:${Math.random()}`),
      });
      await localnet.fundAccount(appAddress, 50_000_000n);
      const method = (name: string, methodArgs: unknown[], note = "") =>
        ({
          arc56,
          method: name,
          methodArgs,
          appID: appId,
          sender,
          note: encoder.encode(note),
        }) as MethodParams<unknown>;
      /** Superbox buys no opcode budget: 15 calls of `noop` pool theirs. */
      const send = async (params: MethodParams<unknown>) => {
        const composer = new TransactionComposer({
          getSuggestedParams: () => algod.getTransactionParams().do(),
        }).addMethodCall(params);
        for (let i = 0; i < 15; i++) {
          composer.addMethodCall(method("noop", [], `noop:${i}`));
        }
        await composer.execute(algod);
      };

      const rows: Record<string, Record<string, number>> = {};
      for (const boxes of [1, 10, 100]) {
        // Data boxes of 8 records of 8 bytes; the last has room for one.
        const name = `s${boxes}`;
        await send(method("superboxCreate", [name, 64n, 8n, "uint64"]));
        const count = boxes * 8 - 1;
        for (let at = 0; at < count; at += 32) {
          await send(
            method("superboxAppend", [name, records(Math.min(32, count - at))]),
          );
        }
        const last = BigInt(count - 1);
        const cost = async (params: MethodParams<unknown>) =>
          (await measure(algod, params)).opcodes;
        rows[`${boxes} data boxes`] = {
          append: await cost(method("superboxAppend", [name, records(1)])),
          "read first": await cost(method("superboxGetValue", [name, 0n])),
          "read last": await cost(method("superboxGetValue", [name, last])),
          "delete last": await cost(
            method("superboxDeleteIndex", [name, last]),
          ),
        };
      }
      console.table(rows);
      // A lookup walks the lengths of the data boxes before the record.
      expect(rows["100 data boxes"]["read last"]).toBeGreaterThan(
        rows["1 data boxes"]["read last"] + 1000,
      );
    },
  );
});

describe("the cost of PackedList", () => {
  test(
    "append, read and remove with 1, 10 and 100 data boxes, as Superbox 2.x above",
    TIMEOUT,
    async () => {
      const rows: Record<string, Record<string, number>> = {};
      for (const boxes of [1, 10, 100]) {
        // Data boxes of 8 records of 8 bytes; the last has room for one.
        const count = boxes * 8 - 1;
        const { name, algod, client, sender } = await build(count, 8, 64);
        const cost = async (params: MethodParams<unknown>) =>
          (await measure(algod, params)).opcodes;
        const at = (index: number) => ({
          args: { name, index: BigInt(index) },
          sender,
        });
        rows[`${boxes} data boxes`] = {
          append: await cost(
            client.params.append({ args: { name, data: records(1) }, sender }),
          ),
          "read first": await cost(client.params.get(at(0))),
          "read last": await cost(client.params.get(at(count - 1))),
          "remove last": await cost(client.params.remove(at(count - 1))),
        };
      }
      console.table(rows);
      // A lookup is arithmetic: the last record of 100 data boxes costs
      // what the last record of one costs, but for the digits of the box.
      expect(
        rows["100 data boxes"]["read last"] - rows["1 data boxes"]["read last"],
      ).toBeLessThan(60);
    },
  );

  const summary: Record<string, Record<string, number>> = {};

  test.each([2, 16, 64])(
    "100, 1,000 and 10,000 records of %i bytes",
    TIMEOUT,
    async (size) => {
      for (const count of [100, 1000, 10000]) {
        const { name, algod, client, appId, sender, minBalance, header, send } =
          await build(count, size, 2048);
        const filled = await minBalance();
        const state = (await readList(algod, appId, name))!;
        const mid = Math.floor(count / 2);
        const record = new Uint8Array(size).fill(9);
        const at = (index: number) => ({
          args: { name, index: BigInt(index) },
          sender,
        });

        const rows: Record<string, Cost & { deposit: number }> = {};
        /** Measures a call, sends it, and notes the deposit that it takes. */
        const run = async (what: string, params: MethodParams<unknown>) => {
          const before = await minBalance();
          const cost = await measure(algod, params);
          await send(params);
          rows[what] = { ...cost, deposit: (await minBalance()) - before };
        };
        await run(
          "append",
          client.params.append({ args: { name, data: record }, sender }),
        );
        rows["read by index"] = {
          ...(await measure(algod, client.params.get(at(mid)))),
          deposit: 0,
        };
        await run(
          "overwrite",
          client.params.set({
            args: { name, index: BigInt(mid), value: record },
            sender,
          }),
        );
        await run("remove in the middle", client.params.remove(at(mid)));
        // With a deleted slot in the list, a read looks at the bitmap box.
        rows["read by index, list with holes"] = {
          ...(await measure(algod, client.params.get(at(mid + 1)))),
          deposit: 0,
        };
        await run(
          "reuse of the deleted slot",
          client.params.insert({
            args: { name, slots: encodeSlots([mid]), data: record },
            sender,
          }),
        );
        console.log(`\n${count} records of ${size} bytes`);
        console.table(rows);

        // A list without deleted slots is its header and its records.
        expect(rows["read by index"].references).toBe(2);
        expect((filled - header) / count).toBeLessThan(size * 440 + 100);
        summary[`${count} x ${size} bytes`] = {
          "data boxes": state.dataBoxes.length,
          "deposit per record": Math.round((filled - header) / count),
          "of which the record": size * 400,
        };
      }
      console.table(summary);
    },
  );

  test.each([8, 16, 32, 64])(
    "measures the three-tier record set: 10,000 records of %i bytes",
    TIMEOUT,
    async (size) => {
      const count = 10_000;
      const {
        name,
        algod,
        client,
        appId,
        sender,
        minBalance,
        header,
        send,
        load,
      } = await build(count, size, 2048, true);
      const filled = await minBalance();
      const state = (await readList(algod, appId, name))!;
      const mid = Math.floor(count / 2);
      const record = new Uint8Array(size).fill(9);
      const at = (index: number) => ({
        args: { name, index: BigInt(index) },
        sender,
      });
      const rows: Record<string, Cost & { deposit: number }> = {};
      const run = async (operation: string, params: MethodParams<unknown>) => {
        const before = await minBalance();
        const cost = await measure(algod, params);
        await send(params);
        rows[operation] = {
          ...cost,
          deposit: (await minBalance()) - before,
        };
      };

      await run(
        "append one",
        client.params.append({ args: { name, data: record }, sender }),
      );
      for (const [label, index] of [
        ["read first", 0],
        ["read middle", mid],
        ["read last", count - 1],
      ] as const) {
        rows[label] = {
          ...(await measure(algod, client.params.get(at(index)))),
          deposit: 0,
        };
      }
      await run(
        "overwrite",
        client.params.set({
          args: { name, index: BigInt(mid), value: record },
          sender,
        }),
      );
      await run("remove", client.params.remove(at(mid)));
      await run(
        "reuse",
        client.params.insert({
          args: { name, slots: encodeSlots([mid]), data: record },
          sender,
        }),
      );
      const hole = mid + 1;
      await send(client.params.remove(at(hole)));
      await run(
        "compact",
        client.params.compact({
          args: { name, slots: encodeSlots([hole]) },
          sender,
        }),
      );

      console.log(`\nPackedList, 10,000 records of ${size} bytes`);
      console.table({
        load: {
          ...load,
          "deposit per record": Math.round((filled - header) / count),
          "data boxes": state.dataBoxes.length,
        },
      });
      console.table(rows);
      expect(state.header.high).toBe(count);
      expect(state.header.valueSize).toBe(size);
    },
  );

  test(
    "compaction of 1, 10 and 100 holes in lists of 1, 10 and 100 data boxes",
    TIMEOUT,
    async () => {
      const rows: Record<string, Record<string, number>> = {};
      for (const boxes of [1, 10, 100]) {
        // 128 records of 16 bytes to a data box of 2,048 bytes.
        const count = boxes * 128;
        const { name, algod, client, sender, send } = await build(
          count,
          16,
          2048,
        );
        // 100 holes in the first data box.
        for (let index = 0; index < 100; index++) {
          await send(
            client.params.remove({
              args: { name, index: BigInt(index) },
              sender,
            }),
          );
        }
        for (const holes of [1, 10, 100]) {
          const cost = await measure(
            algod,
            client.params.compact({
              args: {
                name,
                slots: encodeSlots(
                  Array.from({ length: holes }, (_, index) => index),
                ),
              },
              sender,
            }),
          );
          rows[`${boxes} data boxes, ${holes} holes`] = {
            opcodes: cost.opcodes,
            "per hole": Math.round(cost.opcodes / holes),
            boxes: cost.boxes,
            txns: cost.txns,
            fee: cost.fee,
          };
        }
      }
      console.table(rows);
      // The cost follows the holes and not the size of the list.
      expect(
        rows["100 data boxes, 10 holes"].opcodes /
          rows["10 data boxes, 10 holes"].opcodes,
      ).toBeLessThan(1.1);
    },
  );
});
