/**
 * The ListEngine contract on a LocalNet (algod 4001, KMD 4002):
 *
 *   npx vitest run test/listengine.localnet.test.ts
 *
 * Every call is made on chain and on the model of `clients/layout.ts`.
 * After each call, taken or rejected, the boxes of the list and the minimum
 * balance of the app are what the model says, and a rejected call is
 * rejected with the same error code by both.
 *
 * The last test makes its calls up from random numbers. `FUZZ_RUNS` is the
 * number of apps that it deploys, 5 unless it is set, and `FUZZ_SEED` the
 * seed of the numbers, 1 unless it is set. An app gets 30 to 60 calls.
 */
import { describe, expect, test } from "vitest";
import {
  encodeIds,
  EngineBuilder,
  ENGINE_GROUP_COST,
  engineCallCost,
  engineIds,
  engineItems,
} from "../clients/layout.js";
import type { EngineCall, EngineList } from "../clients/layout.js";
import {
  callParams,
  composer,
  concat,
  openEngine,
  random,
  sameList,
} from "./harness.js";

const TIMEOUT = { timeout: 900_000 };
const RECORD = 16;
const TYPE = "(uint64,uint64)";
const NONE = new Uint8Array();

/** Record `n`: two uint64, `n` and `n * n`. */
function record(n: number): Uint8Array {
  const bytes = new Uint8Array(RECORD);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(0, BigInt(n));
  view.setBigUint64(8, BigInt(n) * BigInt(n));
  return bytes;
}
const records = (...values: number[]) => concat(values.map(record));
const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => from + i);
/** The first uint64 of each record in `bytes`. */
const firsts = (bytes: Uint8Array) =>
  range(0, bytes.length / RECORD).map((i) =>
    Number(
      new DataView(bytes.buffer, bytes.byteOffset + i * RECORD).getBigUint64(0),
    ),
  );
/** The first uint64 of each record of the live slots, by slot id. */
const slotValues = (list: EngineList) =>
  Object.fromEntries(
    [...list.slots]
      .sort((a, b) => a[0] - b[0])
      .map(([id, bytes]) => [id, firsts(bytes)[0]]),
  );

const create = (
  itemSize: number,
  recordSize: number,
  recordType = TYPE,
): EngineCall => ({ kind: "create", itemSize, recordSize, recordType });
const insert = (
  page: number,
  fresh: boolean,
  offset: number,
  items: Uint8Array,
  recordBytes: Uint8Array = NONE,
): EngineCall => ({
  kind: "insert",
  page,
  fresh,
  offset,
  items,
  records: recordBytes,
});
const remove = (
  page: number,
  offset: number,
  n: number,
  ids: Uint8Array = NONE,
): EngineCall => ({ kind: "remove", page, offset, n, ids });
const set = (page: number, at: number, data: Uint8Array): EngineCall => ({
  kind: "set",
  page,
  at,
  data,
});
const move = (
  fromPage: number,
  fromOffset: number,
  n: number,
  toPage: number,
  toFresh: boolean,
  toOffset: number,
): EngineCall => ({
  kind: "move",
  fromPage,
  fromOffset,
  n,
  toPage,
  toFresh,
  toOffset,
});
const drop = (maxBoxes: number): EngineCall => ({ kind: "drop", maxBoxes });

describe("ListEngine on LocalNet", () => {
  test(
    "a list is created with the parts of a layout, once",
    TIMEOUT,
    async () => {
      const { run, refused, model, boxNames, teardown } = await openEngine();
      // Neither part; an item or a record larger than a box; ids wider
      // than four bytes.
      await refused("s_x", create(0, 0), "ERR:SIZE");
      await refused("s_x", create(2049, 0), "ERR:SIZE");
      await refused("p_x", create(0, 2048), "ERR:SIZE");
      await refused("q_x", create(8, RECORD), "ERR:SIZE");

      await run("s_x", create(2048, 0));
      await run("p_x", create(0, 2047));
      await run("q_x", create(4, RECORD));
      await run("b_x", create(1, 0));
      await refused("s_x", create(RECORD, 0), "ERR:EXISTS");
      await refused("q_x", create(2, RECORD), "ERR:EXISTS");
      // A list that holds something is not created again either. The item
      // is one argument of 2,048 bytes.
      await run("s_x", insert(0, true, 0, new Uint8Array(2048)));
      await refused("s_x", create(2048, 0), "ERR:EXISTS");
      expect([...model.keys()].sort()).toEqual(["b_x", "p_x", "q_x", "s_x"]);
      // The name is the stem of the boxes: the engine adds no prefix.
      expect(await boxNames()).toEqual([
        "b_x.meta",
        "p_x.meta",
        "q_x.meta",
        "s_x.meta",
        "s_x[0]",
      ]);

      // A list that is not there takes no call.
      await refused("s_none", insert(0, true, 0, records(1)), "ERR:NEXIST");
      await refused("s_none", remove(0, 0, 1), "ERR:NEXIST");
      await refused("s_none", move(0, 0, 1, 0, true, 0), "ERR:NEXIST");
      await refused("s_none", set(0, 0, record(1)), "ERR:NEXIST");
      await refused("s_none", drop(1), "ERR:NEXIST");
      await teardown();
    },
  );

  test("anyone calls it, on the lists of anyone", TIMEOUT, async () => {
    const { localnet, run, model, teardown } = await openEngine();
    const stranger = await localnet.generateAccount({ fund: 5_000_000n });
    const stem = "s_open";
    await run(stem, create(RECORD, 0), stranger);
    await run(stem, insert(0, true, 0, records(1, 2)));
    await run(stem, set(0, 1, record(20)), stranger);
    await run(stem, remove(0, 0, 1), stranger);
    expect(firsts(engineItems(model.get(stem)!))).toEqual([20]);
    await teardown();
  });

  test("a dense list keeps its pages and its count", TIMEOUT, async () => {
    const { run, refused, model, teardown } = await openEngine();
    const stem = "s_bear.sightings";
    // 128 records of 16 bytes fill a page.
    await run(stem, create(RECORD, 0));
    const values = () =>
      model.get(stem)!.pages.map(({ items }) => firsts(items));

    // The first page must be asked for.
    await refused(stem, insert(0, false, 0, records(1)), "ERR:OOB");
    await run(stem, insert(0, true, 0, records(...range(0, 100))));
    // Bytes that are not whole items; a place past the end of the page; a
    // page past the end of the directory.
    await refused(
      stem,
      insert(0, false, 0, new Uint8Array(RECORD + 1)),
      "ERR:DATALEN",
    );
    await refused(stem, insert(0, false, 101, records(1)), "ERR:OOB");
    await refused(stem, insert(1, false, 0, records(1)), "ERR:OOB");
    await refused(stem, insert(2, true, 0, records(1)), "ERR:OOB");
    // A dense list has no records beside its items.
    await refused(
      stem,
      insert(0, false, 0, records(1), records(1)),
      "ERR:DATALEN",
    );

    // The page takes 28 more records and not one beyond.
    await run(stem, insert(0, false, 100, records(...range(100, 128))));
    await refused(stem, insert(0, false, 128, records(1)), "ERR:FULL");
    await refused(stem, insert(0, false, 5, records(1)), "ERR:FULL");

    // A full page is split by a move into a fresh page; then the insert in
    // its middle fits.
    await run(stem, move(0, 64, 64, 1, true, 0));
    await run(stem, insert(0, false, 10, records(1000, 1001)));
    expect(values()).toEqual([
      [...range(0, 10), 1000, 1001, ...range(10, 64)],
      range(64, 128),
    ]);
    // A fresh page takes no place but its start.
    await refused(stem, insert(1, true, 1, records(1)), "ERR:OOB");

    // Overwrite in place: the same count, inside one page.
    await run(stem, set(1, 0, records(640, 650)));
    await refused(stem, set(1, 63, records(1, 2)), "ERR:OOB");
    await refused(stem, set(2, 0, records(1)), "ERR:OOB");

    // Remove: inside the page only, and no ids are named.
    await refused(stem, remove(0, 60, 7), "ERR:OOB");
    await refused(stem, remove(0, 0, 1, encodeIds([0], 4)), "ERR:DATALEN");
    await run(stem, remove(0, 0, 60));
    // More than is there; into a page that would overflow.
    await refused(stem, move(0, 0, 7, 1, false, 0), "ERR:OOB");
    await run(stem, insert(1, false, 64, records(...range(200, 264))));
    await refused(stem, move(0, 0, 1, 1, false, 0), "ERR:FULL");
    // A page that loses its last item goes, and with it its place in the
    // directory: the target is named as the directory is then.
    await run(stem, remove(1, 0, 122));
    await run(stem, move(0, 0, 6, 0, false, 2));
    expect(values()).toEqual([
      [258, 259, 58, 59, 60, 61, 62, 63, 260, 261, 262, 263],
    ]);
    expect(model.get(stem)!.pages.map((page) => page.id)).toEqual([1]);

    // A drop that started is finished; nothing else is taken.
    expect(await run(stem, drop(1))).toBe(1n);
    await refused(stem, insert(0, true, 0, records(1)), "ERR:NEXIST");
    await refused(stem, remove(0, 0, 1), "ERR:NEXIST");
    expect(await run(stem, drop(1))).toBe(0n);
    expect(model.has(stem)).toBe(false);
    await teardown();
  });

  test("a slot list allocates and frees each slot once", TIMEOUT, async () => {
    const { run, refused, model, teardown } = await openEngine();
    const stem = "p_bear.sightings";
    const ids = (...list: number[]) => encodeIds(list, 4);
    const put = (list: number[], values: number[]) =>
      insert(0, false, 0, ids(...list), records(...values));
    const free = (...list: number[]) => remove(0, 0, 0, ids(...list));
    await run(stem, create(0, RECORD));

    // The first id is 0: no id skips past the next unused one.
    await refused(stem, put([1], [1]), "ERR:SKIP");
    await run(stem, put([0, 1, 2, 3], [10, 11, 12, 13]));
    await refused(stem, put([5], [1]), "ERR:SKIP");
    // A live slot is not allocated again, in another call or in one.
    await refused(stem, put([2], [1]), "ERR:INUSE");
    await refused(stem, put([4, 4], [1, 2]), "ERR:INUSE");
    // As many records as ids, and whole ids.
    await refused(stem, put([4, 5], [1]), "ERR:DATALEN");
    await refused(
      stem,
      insert(0, false, 0, new Uint8Array(5), records(1)),
      "ERR:DATALEN",
    );

    // A slot is freed once, and a free slot is no record to overwrite.
    await run(stem, free(1, 3));
    await refused(stem, free(1), "ERR:DEAD");
    await refused(stem, free(0, 0), "ERR:DEAD");
    await refused(stem, free(9), "ERR:DEAD");
    await refused(stem, set(0, 1, record(1)), "ERR:DEAD");
    await refused(stem, set(0, 0, new Uint8Array(RECORD - 1)), "ERR:DATALEN");
    await run(stem, set(0, 2, record(120)));
    // The box ends after its last live slot; a freed id is used again.
    expect(slotValues(model.get(stem)!)).toEqual({ 0: 10, 2: 120 });
    await run(stem, put([1, 4], [111, 14]));
    expect(slotValues(model.get(stem)!)).toEqual({
      0: 10,
      1: 111,
      2: 120,
      4: 14,
    });

    // No sequence: nothing to move, and a removal names its slots.
    await refused(stem, move(0, 0, 1, 0, true, 0), "ERR:DATALEN");

    // Past the first slot box: 127 records of 16 bytes fill one.
    const perBox = model.get(stem)!.perBox;
    expect(perBox).toBe(127);
    await run(stem, put(range(5, 70), range(5, 70)));
    await run(stem, put(range(70, perBox + 3), range(70, perBox + 3)));
    expect(model.get(stem)!.slots.has(perBox + 2)).toBe(true);
    await run(stem, free(...range(100, perBox + 3)));
    expect(model.get(stem)!.slots.size).toBe(99);
    await teardown();
  });

  test("an ordered list links every id to a record", TIMEOUT, async () => {
    const { run, refused, model, teardown } = await openEngine();
    const stem = "q_bear.sightings";
    const ids = (...list: number[]) => encodeIds(list, 2);
    const link = (
      page: number,
      fresh: boolean,
      offset: number,
      list: number[],
      values: number[],
    ) => insert(page, fresh, offset, ids(...list), records(...values));
    await run(stem, create(2, RECORD));
    const order = () => engineIds(model.get(stem)!);

    await run(stem, link(0, true, 0, [0, 1, 2], [10, 11, 12]));
    // An id without a record, a record without an id, an id in use, an id
    // that skips, and a place that is not there. A call that is rejected
    // at its place has stored no record.
    await refused(stem, insert(0, false, 0, ids(3)), "ERR:DATALEN");
    await refused(
      stem,
      insert(0, false, 0, ids(3), records(1, 2)),
      "ERR:DATALEN",
    );
    await refused(stem, link(0, false, 0, [1], [1]), "ERR:INUSE");
    await refused(stem, link(0, false, 0, [4], [1]), "ERR:SKIP");
    await refused(stem, link(1, false, 0, [3], [1]), "ERR:OOB");
    await refused(stem, link(0, false, 4, [3], [1]), "ERR:OOB");
    expect(slotValues(model.get(stem)!)).toEqual({ 0: 10, 1: 11, 2: 12 });

    // In the middle: no other record is touched.
    await run(stem, link(0, false, 1, [3], [13]));
    expect(order()).toEqual([0, 3, 1, 2]);

    // A removed id is freed with its record; the removal names a place,
    // not ids.
    await refused(stem, remove(0, 3, 2), "ERR:OOB");
    await refused(stem, remove(0, 0, 1, ids(0)), "ERR:DATALEN");
    await run(stem, remove(0, 2, 1));
    expect(order()).toEqual([0, 3, 2]);
    expect(slotValues(model.get(stem)!)).toEqual({ 0: 10, 2: 12, 3: 13 });
    await refused(stem, set(0, 1, record(1)), "ERR:DEAD");
    // The freed id is used again, at another place.
    await run(stem, link(0, false, 0, [1], [111]));
    expect(order()).toEqual([1, 0, 3, 2]);

    // A record changes in place by its id, and changes place by a move:
    // the slots stay as they are.
    await run(stem, set(0, 3, record(130)));
    const before = slotValues(model.get(stem)!);
    await run(stem, move(0, 3, 1, 0, false, 0));
    await run(stem, move(0, 0, 2, 1, true, 0));
    expect(order()).toEqual([0, 3, 2, 1]);
    expect(model.get(stem)!.pages).toHaveLength(2);
    expect(slotValues(model.get(stem)!)).toEqual(before);
    await refused(stem, move(0, 1, 2, 1, false, 0), "ERR:OOB");
    await refused(stem, move(0, 0, 1, 2, false, 0), "ERR:OOB");

    // Dropped page by page, then slot box by slot box.
    expect(await run(stem, drop(2))).toBe(1n);
    await refused(stem, link(0, true, 0, [4], [1]), "ERR:NEXIST");
    expect(await run(stem, drop(2))).toBe(0n);
    await teardown();
  });

  test("a blob is a dense list of bytes", TIMEOUT, async () => {
    const { run, refused, model, teardown } = await openEngine();
    const stem = "b_bear.story";
    const bytes = (length: number, value: number) =>
      new Uint8Array(length).fill(value);
    await run(stem, create(1, 0, "byte"));
    await run(stem, insert(0, true, 0, bytes(1800, 1)));
    await refused(stem, insert(0, false, 1800, bytes(249, 2)), "ERR:FULL");
    await run(stem, insert(0, false, 1800, bytes(248, 2)));
    await run(stem, insert(1, true, 0, bytes(1000, 3)));
    await run(stem, set(0, 1799, bytes(2, 9)));
    await run(stem, remove(0, 10, 1500));
    // The two pages fit one box together: a merge is a move of a page.
    await run(stem, move(1, 0, 1000, 0, false, 548));
    const list = model.get(stem)!;
    expect(list.pages.map((page) => page.items.length)).toEqual([1548]);
    expect(Array.from(list.pages[0].items.slice(288, 302))).toEqual([
      1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 9, 9, 2,
    ]);
    await teardown();
  });

  test(
    "the largest calls stay within what one group can buy",
    TIMEOUT,
    async () => {
      const { run, model, teardown } = await openEngine(60_000_000n);
      const range4 = (from: number, to: number) =>
        encodeIds(range(from, to), 4);
      const bytes = (length: number) => new Uint8Array(length).fill(7);
      // Records of one byte: 1,820 slots in a box, and a call carries
      // hundreds of them.
      const slots = "p_small";
      await run(slots, create(0, 1, "byte"));
      // Runs of 380 slots, as long as the arguments of a call of StoreKit
      // hold.
      for (let from = 0; from < 1520; from += 380) {
        await run(
          slots,
          insert(0, false, 0, range4(from, from + 380), bytes(380)),
        );
      }
      // 200 slots that are each a run of their own: the most that the
      // builder puts in a call.
      await run(
        slots,
        remove(
          0,
          0,
          0,
          encodeIds(
            range(0, 200).map((i) => 1 + 2 * i),
            4,
          ),
        ),
      );
      // All but the first and the last slot, a run at a time.
      const live = [...model.get(slots)!.slots.keys()]
        .filter((id) => id !== 0 && id !== 1519)
        .sort((a, b) => a - b);
      for (let from = 0; from < live.length; from += 300) {
        await run(
          slots,
          remove(0, 0, 0, encodeIds(live.slice(from, from + 300), 4)),
        );
      }
      // The last slot goes: the 1,518 free slots before it are cut from
      // the box, one by one.
      await run(slots, remove(0, 0, 0, range4(1519, 1520)));
      expect([...model.get(slots)!.slots.keys()]).toEqual([0]);

      // An ordered list whose ids run down its page: 200 of them go in
      // one call, each a run of its own.
      const ordered = "q_small";
      await run(ordered, create(2, 1, "byte"));
      await run(
        ordered,
        insert(0, true, 0, encodeIds(range(0, 200), 2), bytes(200)),
      );
      for (let id = 199; id > 0; id--) {
        // Each id in turn to the front: the page ends up turned around.
        await run(ordered, move(0, 199, 1, 0, false, 199 - id));
      }
      expect(engineIds(model.get(ordered)!).slice(0, 3)).toEqual([
        199, 198, 197,
      ]);
      const before = model.get(ordered)!;
      const call = remove(0, 0, 200);
      // The estimate counts 200 runs, and is under the limit of a group.
      expect(engineCallCost(before, call)).toBe(
        400 + 650 + 200 * 200 + 200 * 50 + 200 * 35,
      );
      expect(engineCallCost(before, call)).toBeLessThanOrEqual(
        ENGINE_GROUP_COST,
      );
      await run(ordered, call);
      expect(model.get(ordered)!.slots.size).toBe(0);
      await teardown();
    },
  );

  test(
    "a heavy call leaves the later calls of its group their budget",
    TIMEOUT,
    async () => {
      const { algod, creator, client, run, model, agree, note, teardown } =
        await openEngine(60_000_000n);
      const stem = "p_bear.sightings";
      await run(stem, create(0, 1, "byte"));
      for (let from = 0; from < 760; from += 380) {
        await run(
          stem,
          insert(
            0,
            false,
            0,
            encodeIds(range(from, from + 380), 4),
            new Uint8Array(380).fill(1),
          ),
        );
      }
      // One call that needs many times its own budget, and then fifteen
      // calls that buy none: each overwrites a slot. They brought 700
      // opcodes each, and the first call may not leave them less.
      const heavy = remove(
        0,
        0,
        0,
        encodeIds(
          range(0, 100).map((i) => 2 * i),
          4,
        ),
      );
      const light = range(0, 15).map((i) =>
        set(0, 1 + 2 * i, Uint8Array.of(9)),
      );
      const group = composer(algod);
      group.addMethodCall(callParams(client, creator, stem, heavy));
      for (const call of light) {
        group.addMethodCall(callParams(client, creator, stem, call));
      }
      await group.execute(algod);
      note(stem, heavy);
      for (const call of light) note(stem, call);
      expect(model.get(stem)!.slots.get(27)).toEqual(Uint8Array.of(9));
      expect(model.get(stem)!.slots.size).toBe(660);
      // The list is what the calls made of it.
      await agree(stem);
      await teardown();
    },
  );

  test(
    "a removal that cuts free slots from the end of a box has its budget",
    TIMEOUT,
    async () => {
      const { run, model, teardown } = await openEngine(60_000_000n);
      // Two slot boxes of 31 records of 64 bytes, all live.
      const stem = "p_budget";
      const all = range(0, 62);
      const filled = (n: number) => new Uint8Array(64).fill(n);
      const builder = new EngineBuilder(stem, null);
      builder.create(0, 64, "byte[64]");
      builder.putSlots(all, all.map(filled));
      for (const op of builder.ops) await run(stem, op);
      expect(model.get(stem)!.perBox).toBe(31);

      // Freeing the slots from `k` to the end cuts the free slots from the
      // end of a box and starts the next run right after. The engine once
      // bought too little for that, and the node rejected `k` = 6 and 16.
      // Every `k` is sent: `run` fails on a call that the contract rejects,
      // and on boxes or a minimum balance that differ from the model.
      for (const k of all) {
        await run(stem, remove(0, 0, 0, encodeIds(range(k, 62), 4)));
        expect(model.get(stem)!.slots.size).toBe(k);
        // The slots again, for the next `k`.
        const again = new EngineBuilder(stem, model.get(stem)!);
        again.putSlots(range(k, 62), range(k, 62).map(filled));
        for (const op of again.ops) await run(stem, op);
        expect(model.get(stem)!.slots.size).toBe(62);
      }
      await teardown();
    },
  );

  test(
    "a call buys the opcode budget that its records need",
    TIMEOUT,
    async () => {
      const { run, model, paid, teardown } = await openEngine();
      const dense = "s_long";
      const ordered = "q_long";
      await run(dense, create(RECORD, 0));
      await run(ordered, create(2, RECORD));

      // Items side by side are one write, whatever their number: one fee.
      expect(
        await paid(() =>
          run(dense, insert(0, true, 0, records(...range(0, 118)))),
        ),
      ).toBe(1000n);
      // Each slot is checked and written on its own: 100 records in one
      // call need more than the budget of one transaction.
      const first = range(0, 100);
      expect(
        await paid(() =>
          run(
            ordered,
            insert(0, true, 0, encodeIds(first, 2), records(...first)),
          ),
        ),
      ).toBeGreaterThan(1000n);
      // So does freeing them: every slot is looked at.
      expect(await paid(() => run(ordered, remove(0, 0, 100)))).toBeGreaterThan(
        1000n,
      );
      expect(model.get(ordered)!.slots.size).toBe(0);
      expect(model.get(ordered)!.pages).toEqual([]);
      await teardown();
    },
  );

  test(
    "the builder turns the edits of a list into calls that the contract takes",
    TIMEOUT,
    async () => {
      const { run, model, teardown } = await openEngine(60_000_000n);
      /** Sends the calls that the builder plans for an edit. */
      const edit = async (
        stem: string,
        plan: (builder: EngineBuilder) => void,
      ) => {
        const builder = new EngineBuilder(stem, model.get(stem) ?? null);
        plan(builder);
        for (const op of builder.ops) await run(stem, op);
        // The list of the builder is the list after its calls.
        expect(sameList(model.get(stem) ?? null, builder.list)).toBe(true);
        return builder.ops.map((op) => op.kind);
      };

      // A dense list: the builder fills a page with what one call carries,
      // 118 records of 16 bytes, and splits a full page for an insert in
      // its middle.
      const dense = "s_built";
      await edit(dense, (b) => b.create(RECORD, 0, TYPE));
      expect(
        await edit(dense, (b) => b.insertItems(0, records(...range(0, 300)))),
      ).toEqual(["insert", "insert", "insert"]);
      expect(
        model.get(dense)!.pages.map((page) => page.items.length / RECORD),
      ).toEqual([118, 118, 64]);
      expect(
        await edit(dense, (b) => b.insertItems(50, records(1000, 1001))),
      ).toEqual(["move", "insert"]);
      await edit(dense, (b) => b.setItems(117, records(2000, 2001, 2002)));
      await edit(dense, (b) => b.moveItem(301, 0));
      expect(firsts(engineItems(model.get(dense)!))).toEqual([
        299,
        ...range(0, 50),
        1000,
        1001,
        ...range(50, 115),
        2000,
        2001,
        2002,
        ...range(118, 299),
      ]);
      // A removal across pages, and the merge of what it leaves.
      await edit(dense, (b) => {
        b.removeItems(10, 250);
        b.mergePages();
      });
      expect(model.get(dense)!.pages).toHaveLength(1);
      expect(firsts(engineItems(model.get(dense)!))).toEqual([
        299,
        ...range(0, 9),
        ...range(257, 299),
      ]);

      // An ordered list: the ids are the lowest free ones, and a record
      // keeps its id when it moves.
      const ordered = "q_built";
      await edit(ordered, (b) => b.create(2, RECORD, TYPE));
      await edit(ordered, (b) =>
        b.insertItems(
          0,
          encodeIds(b.freeIds(300), 2),
          records(...range(0, 300)),
        ),
      );
      expect(model.get(ordered)!.slots.size).toBe(300);
      await edit(ordered, (b) => b.removeItems(100, 50));
      await edit(ordered, (b) => {
        const ids = b.freeIds(3);
        expect(ids).toEqual([100, 101, 102]);
        b.insertItems(0, encodeIds(ids, 2), records(7, 8, 9));
      });
      await edit(ordered, (b) => b.moveItem(0, 252));
      await edit(ordered, (b) => b.setSlot(101, record(80)));
      const list = model.get(ordered)!;
      expect(engineIds(list).slice(0, 4)).toEqual([101, 102, 0, 1]);
      expect(engineIds(list).at(-1)).toBe(100);
      expect(slotValues(list)[100]).toBe(7);
      expect(slotValues(list)[101]).toBe(80);

      // A slot list: no sequence, the caller names the slots.
      const slots = "p_built";
      await edit(slots, (b) => b.create(0, RECORD, TYPE));
      await edit(slots, (b) =>
        b.putSlots(b.freeIds(300), range(0, 300).map(record)),
      );
      await edit(slots, (b) => b.freeSlots(range(120, 140)));
      await edit(slots, (b) =>
        b.putSlots(b.freeIds(2), [record(5), record(6)]),
      );
      await edit(slots, (b) => b.setSlot(299, record(3)));
      expect(model.get(slots)!.slots.size).toBe(282);
      expect(slotValues(model.get(slots)!)[121]).toBe(6);

      // Every list goes, a few boxes a call.
      for (const stem of [dense, ordered, slots]) {
        expect((await edit(stem, (b) => b.drop())).at(-1)).toBe("drop");
        expect(model.has(stem)).toBe(false);
      }
      await teardown();
    },
  );
});

/** One list of each layout. The sizes make pages and slot boxes fill soon. */
const SHAPES = [
  // Dense list: four records fill a page.
  { stem: "s_a", itemSize: 512, recordSize: 0, recordType: "byte[512]" },
  // Blob.
  { stem: "b_b.c", itemSize: 1, recordSize: 0, recordType: "byte" },
  // Slot list: six records fill a slot box.
  { stem: "p_ключ", itemSize: 0, recordSize: 300, recordType: "byte[300]" },
  // Ordered list.
  { stem: "q_d", itemSize: 2, recordSize: 300, recordType: "byte[300]" },
];

const KINDS = [
  "create",
  "insert",
  "insert",
  "insert",
  "remove",
  "remove",
  "set",
  "move",
  "move",
  "drop",
] as const;

/** What a random call is made from. */
interface Intent {
  kind: (typeof KINDS)[number];
  list: number;
  a: number;
  b: number;
  c: number;
  d: number;
  n: number;
  /** One call in five is made without regard for the list. */
  wrong: boolean;
}

const filled = (length: number, value: number) =>
  new Uint8Array(length).fill(value & 0xff);

/** The call that an intent means for a list as it is. */
function callOf(
  { kind, a, b, c, d, n, wrong }: Intent,
  shape: (typeof SHAPES)[number],
  list: EngineList | null,
): EngineCall {
  const w = shape.itemSize;
  const r = shape.recordSize;
  const pages = list?.pages.length ?? 0;
  const count = (page: number) =>
    w > 0 && list && page < pages ? list.pages[page].items.length / w : 0;
  const live = list ? [...list.slots.keys()].sort((x, y) => x - y) : [];
  const high = list?.high ?? 0;
  const free = (many: number) => {
    const ids: number[] = [];
    for (let id = 0; ids.length < many; id++) {
      if (!list?.slots.has(id)) ids.push(id);
    }
    return ids;
  };
  const anyIds = Array.from({ length: n }, (_, i) => (d + i * 7) % (high + 3));
  const width = w === 0 ? 4 : w;

  switch (kind) {
    case "create":
      return create(shape.itemSize, shape.recordSize, shape.recordType);
    case "insert": {
      const fresh = pages === 0 ? !wrong : b % 3 === 0;
      const page = pages === 0 ? 0 : a % (pages + 1);
      const offset = fresh
        ? Number(wrong)
        : c % (count(page) + 1 + Number(wrong));
      if (r === 0) {
        // A blob takes a few hundred bytes a call.
        return insert(
          page,
          fresh,
          offset,
          filled(w === 1 ? n * 350 : n * w, d),
        );
      }
      const ids = wrong ? anyIds : free(n);
      return insert(
        page,
        fresh,
        offset,
        encodeIds(ids, width),
        filled(ids.length * r - Number(wrong && d % 5 === 0), d),
      );
    }
    case "remove": {
      if (w === 0) {
        const ids = wrong
          ? anyIds
          : live.slice(a % (live.length + 1)).slice(0, n);
        return remove(0, 0, 0, encodeIds(ids, 4));
      }
      const page = a % Math.max(pages, 1);
      const offset = c % (count(page) + 1);
      const many = (w === 1 ? n * 350 : n) + Number(wrong);
      return remove(
        page,
        offset,
        wrong ? many : Math.min(many, count(page) - offset),
      );
    }
    case "set": {
      if (r > 0) {
        const at =
          wrong || live.length === 0 ? d % (high + 2) : live[a % live.length];
        return set(0, at, filled(r - Number(wrong && d % 4 === 0), d));
      }
      const page = a % Math.max(pages, 1);
      const at = c % Math.max(count(page), 1);
      const many = wrong ? n : Math.min(n, count(page) - at);
      return set(page, at, filled(Math.max(many, 0) * w, d));
    }
    case "move": {
      const fromPage = a % Math.max(pages, 1);
      const fromOffset = c % Math.max(count(fromPage), 1);
      const many = (w === 1 ? n * 350 : n) + Number(wrong);
      const taken = wrong ? many : Math.min(many, count(fromPage) - fromOffset);
      // The target is named as the directory is once the items are out.
      const left = (list?.pages ?? []).map((_, page) => count(page));
      if (fromPage < left.length) left[fromPage] -= Math.max(taken, 0);
      if (left[fromPage] === 0) left.splice(fromPage, 1);
      const toFresh = d % 3 === 0;
      const toPage = b % Math.max(left.length + Number(toFresh), 1);
      return move(
        fromPage,
        fromOffset,
        Math.max(taken, 0),
        toPage,
        toFresh,
        // A wrong call may take more than the page holds.
        toFresh
          ? Number(wrong)
          : d % (Math.max(left[toPage] ?? 0, 0) + 1 + Number(wrong)),
      );
    }
    default:
      return drop(1 + (a % 3));
  }
}

describe("ListEngine against its model on LocalNet (random calls)", () => {
  const runs = Number(process.env.FUZZ_RUNS ?? 5);
  const seed = Number(process.env.FUZZ_SEED ?? 1);

  test(
    "the contract takes and rejects the calls that the model does",
    { timeout: 3_600_000 },
    async () => {
      const next = random(seed);
      let accepted = 0;
      let rejected = 0;
      const outcomes = new Map<string, number>();

      for (let input = 0; input < runs; input++) {
        const { model, attempt, refused, boxNames, teardown } =
          await openEngine(40_000_000n);
        const calls = 30 + next(30);
        for (let i = 0; i < calls; i++) {
          const entry: Intent = {
            kind: KINDS[next(KINDS.length - 1)],
            list: next(SHAPES.length - 1),
            a: next(1000),
            b: next(1000),
            c: next(1000),
            d: next(1000),
            n: 1 + next(2),
            wrong: next(4) === 0,
          };
          const shape = SHAPES[entry.list];
          const before = model.get(shape.stem) ?? null;
          // Most calls go to a list that can take them: a list that is not
          // there is created, a drop that started is finished.
          const usual = !before
            ? "create"
            : before.dropping
              ? "drop"
              : entry.kind;
          const kind = entry.c % 4 === 0 ? entry.kind : usual;
          const call = callOf({ ...entry, kind }, shape, before);

          // The contract rejects the call for the reason that the model
          // gives, or takes it and leaves the boxes that the model says.
          const { code, returned } = await attempt(shape.stem, call);
          const outcome = `${call.kind} ${code ? "rejected" : "accepted"}`;
          outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
          if (code) {
            rejected += 1;
            continue;
          }
          accepted += 1;
          // A drop says whether boxes are left; the other calls say nothing.
          const left = model.has(shape.stem) ? 1n : 0n;
          expect(returned).toBe(call.kind === "drop" ? left : undefined);
        }

        // No box is on chain that the model does not know.
        const names = await boxNames();
        const known = [...model.keys()].sort();
        expect(names.filter((name) => name.endsWith(".meta"))).toEqual(
          known.map((stem) => `${stem}.meta`),
        );
        expect(
          names.every((name) => known.some((stem) => name.startsWith(stem))),
        ).toBe(true);

        // Dropping every list frees the whole deposit, and a list that is
        // gone cannot be dropped again.
        await teardown();
        await refused(SHAPES[0].stem, drop(1), "ERR:NEXIST");
      }

      console.log(`\n${runs} apps, seed ${seed}`);
      console.table(Object.fromEntries([...outcomes].sort()));
      // The inputs must exercise both outcomes, or the test says little.
      expect(accepted * 2).toBeGreaterThan(rejected);
      expect(rejected * 10).toBeGreaterThan(accepted);
      for (const kind of ["insert", "remove", "set", "move", "drop"]) {
        expect(outcomes.has(`${kind} accepted`), `${kind} accepted`).toBe(true);
      }
      for (const kind of ["insert", "remove", "set", "move"]) {
        expect(outcomes.has(`${kind} rejected`), `${kind} rejected`).toBe(true);
      }
    },
  );
});
