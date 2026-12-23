/**
 * What the calls of the list engine cost in each layout, on a LocalNet
 * (algod 4001, KMD 4002):
 *
 *   npx vitest run test/bench.localnet.test.ts
 *
 * The figures are printed; the README, `ANALYSIS.md` and the research note
 * quote them. The record sets are those of `projects/packedlist`,
 * `projects/orderedlist` and `projects/blob`: lists of 10,000 records of 8,
 * 16, 32 and 64 bytes, and a blob of 1 MiB. `BENCH_RECORDS` and
 * `BENCH_BLOB_BYTES` set other sizes.
 *
 * A call is simulated with opcode budget to spare, so the opcodes are those
 * that the call consumes, and the fee is the least that pays for them. The
 * fees paid are what the sender lost in a load, and what the composer sets
 * for a single plan: the engine buys budget for the worst case of each
 * step, so it pays more than the least.
 */
import type { MethodParams } from "@algosdk/transaction-composer";
import { describe, expect, test } from "vitest";
import {
  encodeIds,
  ENGINE_BOX_SIZE,
  EngineBuilder,
  enginePageSize,
  engineCount,
  engineDeposit,
  engineItems,
  engineMetaName,
  readEngineList,
} from "../clients/layout.js";
import type { EngineCall } from "../clients/layout.js";
import { APP_SPEC } from "../clients/listengine/index.js";
import { callParams, composer, concat, sameList } from "./harness.js";
import { createLocalnet, deploy } from "./localnet.js";
import { measure } from "./measure.js";
import type { Cost } from "./measure.js";

const TIMEOUT = { timeout: 3_600_000 };
const COUNT = Number(process.env.BENCH_RECORDS ?? 10_000);
const BLOB = Number(process.env.BENCH_BLOB_BYTES ?? 1_048_576);
const NONE = new Uint8Array();

const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => from + i);

/** A new app, and what the benchmarks do with a list on it. */
async function open(fund: bigint) {
  const localnet = createLocalnet();
  const { algod } = localnet;
  const { client, appId, appAddress, creator } = await deploy(localnet, fund);
  const sender = creator;
  const minBalance = async () =>
    Number((await algod.accountInformation(appAddress).do()).minBalance);
  const balance = async () =>
    (await algod.accountInformation(creator.address.toString()).do()).amount;
  const params = (stem: string, call: EngineCall) =>
    callParams(client, sender, stem, call);
  /** Sends a call; the composer names its boxes. */
  const send = (call: MethodParams<unknown>) =>
    composer(algod).addMethodCall(call).execute(algod);
  /** Sends calls one after the other; returns what the sender paid. */
  const sendAll = async (stem: string, calls: readonly EngineCall[]) => {
    const before = await balance();
    for (const call of calls) await send(params(stem, call));
    return Number(before - (await balance()));
  };
  /**
   * Sends calls one after the other, each simulated first on the chain as
   * it is; returns what they cost together and what the sender paid.
   */
  const sum = async (stem: string, calls: readonly EngineCall[]) => {
    const total: Cost = {
      opcodes: 0,
      boxes: 0,
      references: 0,
      txns: 0,
      fee: 0,
    };
    const before = await balance();
    for (const call of calls) {
      const cost = await measure(algod, params(stem, call));
      total.opcodes += cost.opcodes;
      total.boxes += cost.boxes;
      total.references += cost.references;
      total.txns += cost.txns;
      total.fee += cost.fee;
      await send(params(stem, call));
    }
    return { ...total, "fees paid": Number(before - (await balance())) };
  };
  /**
   * The fees that the composer sets for the calls of a plan as one group:
   * what the sender would pay. The group is built and not sent.
   */
  const feesOf = async (stem: string, calls: readonly EngineCall[]) => {
    const built = composer(algod);
    for (const call of calls) built.addMethodCall(params(stem, call));
    const txns = await built.buildGroup(algod);
    return txns.reduce((fees, { txn }) => fees + Number(txn.fee), 0);
  };
  /** The cost of the calls of a plan, simulated as one group. */
  const group = async (stem: string, calls: readonly EngineCall[]) => ({
    calls: calls.length,
    ...(await measure(
      algod,
      calls.map((call) => params(stem, call)),
    )),
    "fee paid": await feesOf(stem, calls),
  });
  /** Deletes the list, six boxes a call, and leaves no box of it. */
  const drop = async (stem: string) => {
    for (;;) {
      const { methodResults } = await send(
        params(stem, { kind: "drop", maxBoxes: 6 }),
      );
      if (methodResults[0].returnValue === 0n) break;
    }
    expect((await algod.getApplicationBoxes(appId).do()).boxes).toEqual([]);
  };
  return {
    algod,
    appId,
    minBalance,
    params,
    send,
    sendAll,
    sum,
    group,
    drop,
  };
}

/** `count` records of `size` bytes, as the other benchmarks fill them. */
const recordsOf = (count: number, size: number, from = 0) =>
  concat(
    range(from, from + count).map((n) => new Uint8Array(size).fill(n & 0xff)),
  );

/** The four layouts of a list of records of `size` bytes. */
const LAYOUTS = [
  { layout: "dense list", stem: "s_bench", w: (size: number) => size, r: 0 },
  { layout: "slot list", stem: "p_bench", w: () => 0, r: 1 },
  { layout: "ordered list, 2-byte ids", stem: "q_bench", w: () => 2, r: 1 },
  { layout: "ordered list, 4-byte ids", stem: "q_bench", w: () => 4, r: 1 },
];

describe("the cost of the list engine", () => {
  test("the size of the program", TIMEOUT, async () => {
    const { algod, appId } = await open(1_000_000n);
    const { params } = await algod.getApplicationByID(appId).do();
    if (!params) throw new Error("the app has no parameters");
    const approval = params.approvalProgram;
    const { build } = await algod.versionsCheck().do();
    console.log(
      `node ${build.major}.${build.minor}.${build.buildNumber},`,
      `consensus ${(await algod.status().do()).lastVersion}`,
    );
    console.table({
      ListEngine: {
        "approval bytes": approval.length,
        "clear bytes": params.clearStateProgram.length,
        "extra pages": Number(params.extraProgramPages ?? 0),
        "AVM version": approval[0],
        methods: APP_SPEC.methods.length,
      },
    });
    // The program on chain is the one of the ARC-56 file.
    expect(Buffer.from(approval).toString("base64")).toBe(
      APP_SPEC.byteCode?.approval,
    );
    expect(approval.length).toBeLessThanOrEqual(4096);
  });

  test(
    "a call names its page: 1, 10 and 100 pages cost the same",
    TIMEOUT,
    async () => {
      const rows: Record<string, Record<string, number>> = {};
      for (const pages of [1, 10, 100]) {
        // Pages of 8 records of 8 bytes, as the data boxes of 64 bytes in
        // the benchmark of PackedList; the last has room for one.
        const stem = `s${pages}`;
        const { algod, params, sendAll, drop } = await open(20_000_000n);
        const count = pages * 8 - 1;
        await sendAll(stem, [
          { kind: "create", itemSize: 8, recordSize: 0, recordType: "uint64" },
          ...range(0, pages).map((page): EngineCall => ({
            kind: "insert",
            page,
            fresh: true,
            offset: 0,
            items: recordsOf(Math.min(8, count - page * 8), 8, page * 8),
            records: NONE,
          })),
        ]);
        const cost = async (call: EngineCall) =>
          (await measure(algod, params(stem, call))).opcodes;
        const last = pages - 1;
        const one = recordsOf(1, 8, 9);
        rows[`${pages} pages`] = {
          append: await cost({
            kind: "insert",
            page: last,
            fresh: false,
            offset: 7,
            items: one,
            records: NONE,
          }),
          "overwrite first": await cost({
            kind: "set",
            page: 0,
            at: 0,
            data: one,
          }),
          "overwrite last": await cost({
            kind: "set",
            page: last,
            at: 6,
            data: one,
          }),
          "remove last": await cost({
            kind: "remove",
            page: last,
            offset: 6,
            n: 1,
            ids: NONE,
          }),
        };
        await drop(stem);
      }
      console.table(rows);
      // The engine looks a page up by its place in the directory: the last
      // page of 100 costs what the only page of one costs, but for the
      // digits of the page number.
      expect(
        rows["100 pages"]["remove last"] - rows["1 pages"]["remove last"],
      ).toBeLessThan(60);
    },
  );

  const summary: Record<string, Record<string, number>> = {};

  test.each([8, 16, 32, 64])(
    `${COUNT} records of %i bytes in each layout`,
    TIMEOUT,
    async (size) => {
      const count = COUNT;
      const mid = Math.floor(count / 2);
      const one = new Uint8Array(size).fill(9);
      const hundred = recordsOf(100, size, 9);
      // The deposit of the records, their ids and their bitmaps.
      const fund =
        BigInt(Math.ceil(count * (size + 10) * 400 * 1.2)) + 20_000_000n;
      const loads: Record<string, Record<string, number>> = {};

      for (const { layout, stem, w, r } of LAYOUTS) {
        const itemSize = w(size);
        const recordSize = r * size;
        const { algod, appId, minBalance, send, params, sum, group, drop } =
          await open(fund);
        const empty = await minBalance();
        await send(
          params(stem, {
            kind: "create",
            itemSize,
            recordSize,
            recordType: "",
          }),
        );
        const header = await minBalance();

        // The load: the calls that the builder plans for the records.
        const builder = new EngineBuilder(
          stem,
          await readEngineList(algod, appId, stem),
        );
        const data = recordsOf(count, size);
        if (recordSize === 0) builder.insertItems(0, data);
        else if (itemSize === 0) {
          builder.putSlots(
            range(0, count),
            range(0, count).map((n) => data.subarray(n * size, (n + 1) * size)),
          );
        } else {
          builder.insertItems(0, encodeIds(range(0, count), itemSize), data);
        }
        const load = await sum(stem, builder.ops);
        const filled = await minBalance();
        const list = (await readEngineList(algod, appId, stem))!;
        expect(sameList(list, builder.list)).toBe(true);
        expect(engineCount(list)).toBe(count);
        // The deposit is what the model works out from the content.
        expect(filled - empty).toBe(Number(engineDeposit(stem, list)));
        loads[layout] = {
          calls: builder.ops.length,
          ...load,
          "deposit per record": Math.round((filled - header) / count),
          "of which the record": size * 400,
          pages: list.pages.length,
          "slot boxes": Math.ceil(list.high / (list.perBox || 1)),
        };

        // The calls: each is planned on the list as the load left it, and
        // the calls of a plan are simulated as one group.
        const plan = (edit: (b: EngineBuilder) => void) => {
          const b = new EngineBuilder(stem, list);
          edit(b);
          return group(stem, b.ops);
        };
        const calls: Record<string, Awaited<ReturnType<typeof group>>> = {};
        if (itemSize === 0) {
          calls["append one"] = await plan((b) => b.putSlots([count], [one]));
          calls["append 100"] = await plan((b) =>
            b.putSlots(
              range(count, count + 100),
              range(0, 100).map((n) =>
                hundred.subarray(n * size, (n + 1) * size),
              ),
            ),
          );
          calls["overwrite one"] = await plan((b) => b.setSlot(mid, one));
          calls["remove one in middle"] = await plan((b) => b.freeSlots([mid]));
          calls["remove 100 in middle"] = await plan((b) =>
            b.freeSlots(range(mid, mid + 100)),
          );
          calls["remove one and reuse its slot"] = await plan((b) => {
            b.freeSlots([mid]);
            b.putSlots([mid], [one]);
          });
        } else {
          const ids = (b: EngineBuilder, n: number) =>
            recordSize === 0 ? NONE : encodeIds(b.freeIds(n), itemSize);
          const insert = (b: EngineBuilder, at: number, records: Uint8Array) =>
            recordSize === 0
              ? b.insertItems(at, records)
              : b.insertItems(at, ids(b, records.length / size), records);
          calls["append one"] = await plan((b) => insert(b, count, one));
          calls["insert one in middle"] = await plan((b) =>
            insert(b, mid, one),
          );
          calls["insert 100 in middle"] = await plan((b) =>
            insert(b, mid, hundred),
          );
          calls["move one to head"] = await plan((b) => b.moveItem(mid, 0));
          if (recordSize > 0) {
            // 100 ids from the start of the page in the middle of the
            // directory, to a new page at the head.
            calls["move 100 to head"] = await plan((b) =>
              b.call({
                kind: "move",
                fromPage: Math.floor(list.pages.length / 2),
                fromOffset: 0,
                n: 100,
                toPage: 0,
                toFresh: true,
                toOffset: 0,
              }),
            );
            // The record at the middle, by its id.
            calls["overwrite one"] = await plan((b) => b.setSlot(mid, one));
          } else {
            calls["overwrite one"] = await plan((b) => b.setItems(mid, one));
          }
          calls["remove one in middle"] = await plan((b) =>
            b.removeItems(mid, 1),
          );
          calls["remove 100 in middle"] = await plan((b) =>
            b.removeItems(mid, 100),
          );
        }
        console.log(`\n${count} records of ${size} bytes, ${layout}`);
        console.table(calls);
        await drop(stem);
      }

      // A dense list whose pages are full: 2,048 bytes, not the 1,900 that
      // the builder puts in a call.
      {
        const stem = "s_bench";
        const perPage = Math.floor(ENGINE_BOX_SIZE / size);
        const { algod, appId, minBalance, send, params, sum, drop } =
          await open(fund);
        await send(
          params(stem, {
            kind: "create",
            itemSize: size,
            recordSize: 0,
            recordType: "",
          }),
        );
        const header = await minBalance();
        const load = await sum(
          stem,
          range(0, Math.ceil(count / perPage)).map((page): EngineCall => ({
            kind: "insert",
            page,
            fresh: true,
            offset: 0,
            items: recordsOf(
              Math.min(perPage, count - page * perPage),
              size,
              page * perPage,
            ),
            records: NONE,
          })),
        );
        const filled = await minBalance();
        const list = (await readEngineList(algod, appId, stem))!;
        expect(engineCount(list)).toBe(count);
        loads["dense list, full pages"] = {
          calls: list.pages.length,
          ...load,
          "deposit per record": Math.round((filled - header) / count),
          "of which the record": size * 400,
          pages: list.pages.length,
          "slot boxes": 0,
        };
        await drop(stem);
      }

      console.log(`\nThe load of ${count} records of ${size} bytes`);
      console.table(loads);
      for (const [layout, load] of Object.entries(loads)) {
        summary[`${count} x ${size} bytes, ${layout}`] = {
          "deposit per record": load["deposit per record"],
          "of which the record": load["of which the record"],
        };
      }
      console.table(summary);
    },
  );

  const blobs: Record<string, Record<string, number>> = {};

  test.each([
    // What the builder puts in a call, and so in a page: 1,900 bytes.
    { page: enginePageSize(1) },
    // A full page: the chunk of 2,048 bytes of BlobStorage.
    { page: ENGINE_BOX_SIZE },
  ])(
    `an upload of ${BLOB} bytes in pages of $page bytes`,
    TIMEOUT,
    async ({ page }) => {
      const stem = "b_blob";
      const { algod, appId, minBalance, send, params, sendAll, drop } =
        await open(BigInt(Math.ceil(BLOB * 400 * 1.1)) + 20_000_000n);
      await send(
        params(stem, {
          kind: "create",
          itemSize: 1,
          recordSize: 0,
          recordType: "byte",
        }),
      );
      const header = await minBalance();
      const data = Uint8Array.from(
        { length: BLOB },
        (_, i) => (i * 7 + (i >> 8) * 13 + 1) & 0xff,
      );
      // The calls of the builder, or one call for each full page.
      const builder = new EngineBuilder(
        stem,
        await readEngineList(algod, appId, stem),
      );
      builder.insertItems(0, data);
      const calls: readonly EngineCall[] =
        page === builder.pageSize
          ? builder.ops
          : range(0, Math.ceil(BLOB / page)).map((n) => ({
              kind: "insert",
              page: n,
              fresh: true,
              offset: 0,
              items: data.subarray(n * page, Math.min(BLOB, (n + 1) * page)),
              records: NONE,
            }));
      // A call in the middle of the upload, and the last one: the meta box
      // holds four bytes for each page, and passes one box reference.
      const half = Math.floor(calls.length / 2);
      let fees = await sendAll(stem, calls.slice(0, half));
      const middle = await measure(algod, params(stem, calls[half]));
      fees += await sendAll(stem, calls.slice(half, -1));
      const last = await measure(algod, params(stem, calls.at(-1)!));
      fees += await sendAll(stem, calls.slice(-1));
      const meta = await algod
        .getApplicationBoxByName(appId, engineMetaName(stem))
        .do();

      const list = (await readEngineList(algod, appId, stem))!;
      expect(Buffer.from(engineItems(list)).equals(Buffer.from(data))).toBe(
        true,
      );
      const deposit = (await minBalance()) - header;
      blobs[`pages of ${page} bytes`] = {
        pages: list.pages.length,
        calls: calls.length,
        "transactions in a call": 1,
        "opcodes of a call": middle.opcodes,
        "references of a call": middle.references,
        "references of the last call": last.references,
        "bytes of the meta box": meta.value.length,
        "fees of the upload": fees,
        deposit,
        "of which the bytes": BLOB * 400,
        "beyond the bytes": deposit - BLOB * 400,
      };
      console.table(blobs);
      await drop(stem);
    },
  );
});
