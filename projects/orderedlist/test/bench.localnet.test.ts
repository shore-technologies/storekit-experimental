/**
 * What the calls of OrderedList cost, on a LocalNet (algod 4001, KMD 4002):
 *
 *   npx vitest run test/bench.localnet.test.ts
 *
 * The figures are printed; the README and the research note quote them. A
 * call is simulated with opcode budget to spare, so the opcodes are those
 * that the call consumes, and the fee is the least that pays for them.
 */
import { TransactionComposer } from "@algosdk/transaction-composer";
import type { MethodParams } from "@algosdk/transaction-composer";
import { describe, expect, test } from "vitest";
import { decodeIds, encodeRun, readList } from "../clients/layout.js";
import { createLocalnet, deploy } from "./localnet.js";
import { measure } from "./measure.js";
import type { Cost } from "./measure.js";

const TIMEOUT = { timeout: 3_600_000 };
const NONE = new Uint8Array();
/** The opcode budget of a group: 16 app calls and 256 top-ups of 700. */
const GROUP_BUDGET = 700 * (16 + 256);

/** A list of `count` records of `size` bytes on a new app. */
async function build(name: string, count: number, size: number) {
  const localnet = createLocalnet();
  const { algod } = localnet;
  // The deposit of the records, their ids and their table entries.
  const fund = BigInt(Math.ceil(count * (size + 10) * 400 * 1.2)) + 20_000_000n;
  const { client, appId, appAddress, creator } = await deploy(localnet, fund);
  const sender = creator;
  const minBalance = async () =>
    Number((await algod.accountInformation(appAddress).do()).minBalance);
  const empty = await minBalance();
  await client.call.create({
    args: { name, size_hint: BigInt(size), id_width: 4n, record_type: "" },
    sender,
  });
  const header = await minBalance();

  // An insert of the contract returns 254 ids at most, and a run is one
  // argument of 4,094 bytes at most.
  const run = Math.min(250, Math.floor(4000 / (size + 2)));
  const ids: number[] = [];
  for (let at = 0; at < count; at += run) {
    const n = Math.min(run, count - at);
    const { returnValue } = await client.call.insert({
      args: {
        name,
        pos: BigInt(at),
        records: encodeRun(
          Array.from({ length: n }, (_, i) =>
            new Uint8Array(size).fill((at + i) & 0xff),
          ),
        ),
        reuse: NONE,
      },
      sender,
    });
    ids.push(...decodeIds(returnValue, 4));
  }
  return { algod, client, appId, sender, ids, minBalance, empty, header };
}

describe("the cost of OrderedList", () => {
  const summary: Record<string, Record<string, number>> = {};

  test.each([2, 16, 64])(
    "100, 1,000 and 10,000 records of %i bytes",
    TIMEOUT,
    async (size) => {
      const readById: number[] = [];
      for (const count of [100, 1000, 10000]) {
        const name = "bench";
        const { algod, client, appId, sender, ids, minBalance, header } =
          await build(name, count, size);
        const filled = await minBalance();
        const state = (await readList(algod, appId, name))!;
        const mid = Math.floor(count / 2);
        const record = new Uint8Array(size).fill(9);
        const one = encodeRun([record]);

        const calls: Record<string, MethodParams<unknown>> = {
          append: client.params.insert({
            args: { name, pos: BigInt(count), records: one, reuse: NONE },
            sender,
          }),
          "insert at head": client.params.insert({
            args: { name, pos: 0n, records: one, reuse: NONE },
            sender,
          }),
          "move to head": client.params.move({
            args: { name, from: BigInt(mid), to: 0n, n: 1n },
            sender,
          }),
          "remove in the middle": client.params.remove({
            args: { name, pos: BigInt(mid), n: 1n },
            sender,
          }),
          "resize by 8 bytes": client.params.set({
            args: {
              name,
              id: BigInt(ids[mid]),
              record: new Uint8Array(size + 8),
            },
            sender,
          }),
          "read by id": client.params.get({
            args: { name, id: BigInt(ids[mid]) },
            sender,
          }),
          "read by position": client.params.get_at({
            args: { name, pos: BigInt(mid) },
            sender,
          }),
        };
        const rows: Record<string, Cost & { deposit: number }> = {};
        for (const [what, params] of Object.entries(calls)) {
          rows[what] = { ...(await measure(algod, params)), deposit: 0 };
        }
        // The deposit that a call takes or frees: the calls that change
        // the size of the list are sent, one after the other.
        let balance = filled;
        for (const what of [
          "append",
          "insert at head",
          "resize by 8 bytes",
          "remove in the middle",
        ]) {
          await new TransactionComposer({
            getSuggestedParams: () => algod.getTransactionParams().do(),
          })
            .addMethodCall(calls[what])
            .execute(algod);
          const after = await minBalance();
          rows[what].deposit = after - balance;
          balance = after;
        }
        console.log(`\n${count} records of ${size} bytes`);
        console.table(rows);

        summary[`${count} x ${size} bytes`] = {
          "order pages": state.header.pageCount,
          "slot boxes": state.slotBoxes.size,
          "deposit per record": Math.round((filled - header) / count),
          "of which the record": size * 400,
        };
        readById.push(rows["read by id"].opcodes);
        expect(rows["read by id"].references).toBe(2);
      }
      // A read by id costs the same in a list of any length.
      expect(Math.max(...readById) - Math.min(...readById)).toBeLessThan(40);
      console.table(summary);
    },
  );

  test(
    "calls by position walk the page directory: the cost of a page",
    TIMEOUT,
    async () => {
      // 100,000 records of no bytes: 261 order pages.
      const name = "walk";
      const count = 100_000;
      const { algod, client, appId, sender } = await build(name, count, 0);
      const { header } = (await readList(algod, appId, name))!;
      const pages = header.pageCount;
      expect(pages).toBe(Math.ceil(count / 384));

      const one = encodeRun([NONE]);
      /** A call at the first position and the same call at the last. */
      const pairs: Record<string, (pos: bigint) => MethodParams<unknown>> = {
        "id at": (pos) => client.params.id_at({ args: { name, pos }, sender }),
        "read by position": (pos) =>
          client.params.get_at({ args: { name, pos }, sender }),
        insert: (pos) =>
          client.params.insert({
            args: { name, pos, records: one, reuse: NONE },
            sender,
          }),
        remove: (pos) =>
          client.params.remove({ args: { name, pos, n: 1n }, sender }),
        // Out of the page and into it again: two walks.
        move: (pos) =>
          client.params.move({
            args: { name, from: pos, to: pos === 0n ? 1n : pos - 1n, n: 1n },
            sender,
          }),
      };
      const rows: Record<string, Record<string, number>> = {};
      for (const [what, params] of Object.entries(pairs)) {
        const first = await measure(algod, params(0n));
        const last = await measure(algod, params(BigInt(count - 1)));
        const perPage = (last.opcodes - first.opcodes) / (pages - 1);
        rows[what] = {
          "first page": first.opcodes,
          "last page": last.opcodes,
          "per page": Math.round(perPage * 10) / 10,
          // The page count at which the call takes the budget of a group.
          "pages in a group": Math.floor(
            (GROUP_BUDGET - first.opcodes) / perPage,
          ),
          "at 500 pages": Math.round(first.opcodes + perPage * 499),
        };
      }
      console.log(`\n${count} records in ${pages} order pages`);
      console.table(rows);
      expect(rows.move["per page"]).toBeGreaterThan(rows["id at"]["per page"]);
    },
  );
});
