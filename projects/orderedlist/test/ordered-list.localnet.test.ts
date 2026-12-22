/**
 * The OrderedList contract on a LocalNet (algod 4001, KMD 4002):
 *
 *   npx vitest run test/ordered-list.localnet.test.ts
 */
import { describe, expect, test } from "vitest";
import {
  boxNames,
  encodeIds,
  encodeRun,
  readList,
  touched,
} from "../clients/layout.js";
import { openList as setup, random, sendWith } from "./harness.js";

const TIMEOUT = { timeout: 600_000 };
const NONE = new Uint8Array();

/** Record `n` of `length` bytes: the bytes depend on both. */
function record(n: number, length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (n * 31 + i * 7 + 1) & 0xff);
}

/** Records `from` to `from + n - 1`, each of `length` bytes. */
function batch(from: number, n: number, length: number): Uint8Array[] {
  return Array.from({ length: n }, (_, i) => record(from + i, length));
}

describe("OrderedList on LocalNet", () => {
  test("a new list is a header and nothing else", TIMEOUT, async () => {
    const { algod, client, appId, creator, check } = await setup("bears", {
      size_hint: 64n,
      id_width: 4n,
      record_type: "(uint64,string)",
    });

    const { header, boxes } = await check();
    expect(header).toEqual({
      layout: 1,
      dropping: false,
      idWidth: 4,
      slotsPerBox: 23,
      slotFill: 1536,
      pageCap: 512,
      pageFill: 384,
      count: 0,
      slotHigh: 0,
      nextPageId: 0,
      pageCount: 0,
      dirOffset: 24 + "(uint64,string)".length,
      recordType: "(uint64,string)",
      pages: [],
    });
    expect(boxes).toEqual(["q_bears.meta"]);

    const named = (name: string) => ({ args: { name }, sender: creator });
    expect((await client.call.exists(named("bears"))).returnValue).toBe(true);
    expect((await client.call.exists(named("bear"))).returnValue).toBe(false);
    expect((await client.call.count(named("bears"))).returnValue).toBe(0n);
    expect(await readList(algod, appId, "bear")).toBeUndefined();
  });

  test(
    "appends of mixed lengths span slot boxes and order pages, and read back by id and by position",
    TIMEOUT,
    async () => {
      const { client, creator, model, insert, check, get, idAt, getAt } =
        await setup("bears", { size_hint: 6n, id_width: 2n });

      // 1,000 records of 0 to 12 bytes, in runs of 200.
      let n = 0;
      for (let run = 0; run < 5; run++) {
        const records = Array.from({ length: 200 }, () => {
          n += 1;
          return record(n, n % 13);
        });
        const ids = await insert(model.count, records);
        expect(new Set(ids).size).toBe(200);
        await check();
      }

      const { header, order, boxes } = await check();
      expect(header.count).toBe(1000);
      expect(header.slotsPerBox).toBe(191);
      // 768 ids fill a page of 2-byte ids to 75%.
      expect(header.pages).toEqual([
        { pageId: 0, count: 768 },
        { pageId: 1, count: 232 },
      ]);
      const slotBoxes = boxes.filter((box) => box.includes(".slots["));
      expect(slotBoxes.length).toBeGreaterThan(4);
      // Ids rise with the position, and a slot box that fills by bytes
      // before it fills by slots leaves ids unused.
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(header.slotHigh).toBe(order[999] + 1);
      expect(header.slotHigh).toBeGreaterThan(1000);

      expect(
        (await client.call.count({ args: { name: "bears" }, sender: creator }))
          .returnValue,
      ).toBe(1000n);
      for (const pos of [0, 1, 12, 190, 191, 500, 767, 768, 998, 999]) {
        const { id, record: expected } = model.items[pos];
        expect(await idAt(pos)).toBe(id);
        expect(await get(id)).toEqual(expected);
        expect(await getAt(pos)).toEqual(expected);
      }
    },
  );

  test("a slot box takes records up to its fill target", TIMEOUT, async () => {
    const { insert, check } = await setup("bears", {
      size_hint: 500n,
      id_width: 4n,
    });

    // Three ids to a slot box: 1,534 / 502.
    const ids = await insert(
      0,
      [500, 500, 500, 500, 5].map((length, n) => record(n, length)),
    );
    expect(ids).toEqual([0, 1, 2, 3, 4]);
    // Box 1 holds 511 bytes. 1,100 more would pass the target of 1,536, so
    // the record starts box 2 and id 5 stays free.
    expect(await insert(5, [record(5, 1100)])).toEqual([6]);
    // The next record is small enough for box 2.
    expect(await insert(6, [record(6, 100)])).toEqual([7]);

    const { header, boxes } = await check();
    expect(header.slotsPerBox).toBe(3);
    expect(header.slotHigh).toBe(8);
    expect(boxes).toEqual([
      "q_bears.meta",
      "q_bears.order[0]",
      "q_bears.slots[0]",
      "q_bears.slots[1]",
      "q_bears.slots[2]",
    ]);
  });

  test(
    "a record that fits in no slot box goes to a spill box",
    TIMEOUT,
    async () => {
      const { algod, appId, client, creator, insert, check, get, getAt } =
        await setup("bears", { size_hint: 16n, id_width: 4n });

      const records = [
        record(0, 10),
        record(1, 3000),
        record(2, 10),
        // The largest record that a slot box holds, and one byte more.
        record(3, 2044),
        record(4, 2045),
        // The largest record that one argument of a call carries.
        record(5, 4092),
      ];
      expect(await insert(0, records.slice(0, 3))).toEqual([0, 1, 2]);
      const fresh = await insert(3, records.slice(3, 4));
      const spilled = [
        1,
        ...(await insert(4, records.slice(4, 5))),
        ...(await insert(5, records.slice(5))),
      ];

      const list = await check();
      expect([...list.spilled]).toEqual(spilled);
      // A spilled record takes two bytes of its slot box, so ids 0 to 2
      // share box 0; the 2,044-byte record has a slot box to itself.
      expect(fresh[0] % list.header.slotsPerBox).toBe(0);
      for (const id of spilled) {
        expect(list.boxes).toContain(`q_bears.spill[${id}]`);
      }
      expect(await get(1)).toEqual(records[1]);
      // The record of 4,092 bytes is too long to be a return value even in
      // a simulation; `check` has read it from its spill box.
      expect(await getAt(4)).toEqual(records[4]);
      expect(await get(fresh[0])).toEqual(records[3]);
      // On chain a call returns its record in a log, and logs hold 1,024
      // bytes: the contract cannot return these records, the library can.
      await expect(
        client.call.get({ args: { name: "bears", id: 1n }, sender: creator }),
      ).rejects.toThrow("logs too large");
      expect(
        (
          await client.call.get({
            args: { name: "bears", id: 0n },
            sender: creator,
          })
        ).returnValue,
      ).toEqual(records[0]);

      // Every box of the app is a box of the list, named `q_<name>.` and
      // its segment.
      const all = await boxNames(algod, appId);
      expect(all).toEqual(list.boxes);
      for (const box of all) {
        expect(box).toMatch(
          /^q_bears\.(meta|order\[\d+\]|slots\[\d+\]|spill\[\d+\])$/,
        );
      }
      expect(all.filter((box) => box.includes(".spill[")).length).toBe(3);
    },
  );

  test("a record of no bytes is a live record", TIMEOUT, async () => {
    const { insert, check, get, getAt } = await setup("bears", {
      size_hint: 0n,
      id_width: 2n,
    });

    const ids = await insert(0, [NONE, record(1, 3), NONE, NONE]);
    expect(ids).toEqual([0, 1, 2, 3]);
    await check();
    expect(await get(0)).toEqual(NONE);
    expect(await get(1)).toEqual(record(1, 3));
    expect(await getAt(3)).toEqual(NONE);
    // A run of no records changes nothing.
    expect(await insert(4, [])).toEqual([]);
    await check();
  });

  test("two lists of one app share no box", TIMEOUT, async () => {
    const { client, creator, algod, appId, insert, check } = await setup(
      "bears",
      { size_hint: 8n, id_width: 4n },
    );
    await client.call.create({
      args: { name: "bear", size_hint: 8n, id_width: 2n, record_type: "" },
      sender: creator,
    });
    await insert(0, [record(0, 8), record(1, 8)]);
    await client.call.insert({
      args: {
        name: "bear",
        pos: 0n,
        records: encodeRun([record(7, 5)]),
        reuse: NONE,
      },
      sender: creator,
    });

    await check();
    const other = await readList(algod, appId, "bear");
    expect(other!.order).toEqual([0]);
    expect(other!.records.get(0)).toEqual(record(7, 5));
    expect(other!.boxes).toEqual([
      "q_bear.meta",
      "q_bear.order[0]",
      "q_bear.slots[0]",
    ]);
  });

  test("calls that cannot be done fail with their error", TIMEOUT, async () => {
    const { client, creator, insert } = await setup("bears", {
      size_hint: 16n,
      id_width: 4n,
    });
    const sender = creator;
    const create = (args: { size_hint: bigint; id_width: bigint }) =>
      client.call.create({
        args: { name: "wolves", record_type: "", ...args },
        sender,
      });
    const put = (name: string, pos: bigint, records: Uint8Array) =>
      client.call.insert({ args: { name, pos, records, reuse: NONE }, sender });

    await expect(
      client.call.create({
        args: { name: "bears", size_hint: 16n, id_width: 4n, record_type: "" },
        sender,
      }),
    ).rejects.toThrow("ERR:EXISTS");
    await expect(create({ size_hint: 16n, id_width: 3n })).rejects.toThrow(
      "ERR:IDWIDTH",
    );
    await expect(create({ size_hint: 4095n, id_width: 4n })).rejects.toThrow(
      "ERR:SIZE",
    );

    const missing = { args: { name: "wolves" }, sender };
    await expect(client.call.count(missing)).rejects.toThrow("ERR:NEXIST");
    await expect(put("wolves", 0n, encodeRun([NONE]))).rejects.toThrow(
      "ERR:NEXIST",
    );
    await expect(
      client.call.get({ args: { name: "wolves", id: 0n }, sender }),
    ).rejects.toThrow("ERR:NEXIST");
    await expect(
      client.call.id_at({ args: { name: "wolves", pos: 0n }, sender }),
    ).rejects.toThrow("ERR:NEXIST");

    // A length without its bytes, and half a length.
    await expect(put("bears", 0n, Uint8Array.of(0, 5, 1, 2))).rejects.toThrow(
      "ERR:DATALEN",
    );
    await expect(put("bears", 0n, Uint8Array.of(0, 1, 9, 0))).rejects.toThrow(
      "ERR:DATALEN",
    );

    await insert(0, [record(0, 4), record(1, 4)]);
    await expect(put("bears", 3n, encodeRun([NONE]))).rejects.toThrow(
      "ERR:OOB",
    );
    await expect(
      client.call.id_at({ args: { name: "bears", pos: 2n }, sender }),
    ).rejects.toThrow("ERR:OOB");
    await expect(
      client.call.get_at({ args: { name: "bears", pos: 2n }, sender }),
    ).rejects.toThrow("ERR:OOB");
    // An id past the last one of its slot box, and an id of no slot box.
    await expect(
      client.call.get({ args: { name: "bears", id: 2n }, sender }),
    ).rejects.toThrow("ERR:DEAD");
    await expect(
      client.call.get({ args: { name: "bears", id: 100_000n }, sender }),
    ).rejects.toThrow("ERR:DEAD");
  });
});

describe("OrderedList changes on LocalNet", () => {
  test(
    "inserts at the head, in the middle and at the end leave the other records as they are",
    TIMEOUT,
    async () => {
      const { insert, check, idAt, get } = await setup("bears", {
        size_hint: 8n,
        id_width: 2n,
      });

      const first = await insert(0, batch(0, 10, 8));
      const head = await insert(0, batch(10, 3, 5));
      const middle = await insert(7, batch(20, 2, 12));
      const tail = await insert(15, batch(30, 2, 0));

      // Every insert has compared the list with the model: the old records
      // have their ids and their bytes.
      const { order } = await check();
      expect(order).toEqual([
        ...head,
        ...first.slice(0, 4),
        ...middle,
        ...first.slice(4),
        ...tail,
      ]);
      expect(first).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(new Set(order).size).toBe(17);
      expect(await idAt(7)).toBe(middle[0]);
      expect(await idAt(9)).toBe(first[4]);
      expect(await get(first[9])).toEqual(record(9, 8));
    },
  );

  test("an insert into a full page splits it", TIMEOUT, async () => {
    const { client, creator, insert, check } = await setup("bears", {
      size_hint: 2n,
      id_width: 4n,
    });
    const pages = async () => (await check()).header.pages;

    await insert(0, batch(0, 200, 2));
    await insert(200, batch(200, 200, 2));
    // An append fills a page of 4-byte ids to 384 of its 512.
    expect(await pages()).toEqual([
      { pageId: 0, count: 384 },
      { pageId: 1, count: 16 },
    ]);

    // The room above the fill target takes inserts without a split.
    await insert(10, batch(400, 60, 2));
    await insert(100, batch(460, 60, 2));
    expect(await pages()).toEqual([
      { pageId: 0, count: 504 },
      { pageId: 1, count: 16 },
    ]);

    // 564 ids are more than a page holds: they go to two pages.
    await insert(500, batch(520, 60, 2));
    expect(await pages()).toEqual([
      { pageId: 0, count: 282 },
      { pageId: 2, count: 282 },
      { pageId: 1, count: 16 },
    ]);

    const { header } = await check();
    expect(header.nextPageId).toBe(3);
    expect(header.count).toBe(580);

    // A run is at most 2,048 bytes of ids: 512 ids of 4 bytes.
    await expect(
      client.call.insert({
        args: {
          name: "bears",
          pos: 0n,
          records: encodeRun(batch(0, 513, 0)),
          reuse: NONE,
        },
        sender: creator,
        // More budget top-ups than the composer allows for.
        staticFee: 300_000n,
      }),
    ).rejects.toThrow("ERR:RUNLEN");
    await expect(
      client.call.remove({
        args: { name: "bears", pos: 0n, n: 513n },
        sender: creator,
      }),
    ).rejects.toThrow("ERR:RUNLEN");
    await check();
  });

  test("a long run into a page splits it in three", TIMEOUT, async () => {
    const { insert, move, check } = await setup("bears", {
      size_hint: 2n,
      id_width: 4n,
    });
    for (let at = 0; at < 1200; at += 200) {
      await insert(at, batch(at, 200, 2));
    }
    expect((await check()).header.pages).toEqual([
      { pageId: 0, count: 384 },
      { pageId: 1, count: 384 },
      { pageId: 2, count: 384 },
      { pageId: 3, count: 48 },
    ]);

    // The first 500 ids leave page 0, which goes, and page 1. They go into
    // page 2: 884 ids make three pages of 75% or less. A move returns no
    // ids, so it takes a longer run than an insert of the contract.
    await move(0, 400, 500);
    const { header } = await check();
    expect(header.pages).toEqual([
      { pageId: 1, count: 268 },
      { pageId: 2, count: 295 },
      { pageId: 4, count: 295 },
      { pageId: 5, count: 294 },
      { pageId: 3, count: 48 },
    ]);
    expect(header.nextPageId).toBe(6);
  });

  test(
    "a remove across pages deletes an emptied page, merges an underfull one and shrinks the slot boxes",
    TIMEOUT,
    async () => {
      const { insert, remove, check } = await setup("bears", {
        size_hint: 2n,
        id_width: 4n,
      });
      for (let at = 0; at < 800; at += 200) {
        await insert(at, batch(at, 200, 2));
      }
      const before = await check();
      expect(before.header.pages.map((page) => page.count)).toEqual([
        384, 384, 32,
      ]);
      // 383 ids to a slot box: 4 bytes for each record of 2 bytes.
      expect(before.header.slotsPerBox).toBe(383);
      expect([...before.slotBoxes.keys()]).toEqual([0, 1, 2]);

      // Positions 380 to 769 are the ids of the same numbers: the end of
      // page 0, all of page 1 and the start of page 2.
      const removed = await remove(380, 390);
      expect(removed).toEqual(Array.from({ length: 390 }, (_, i) => 380 + i));
      const after = await check();
      expect(after.header.pages).toEqual([
        { pageId: 0, count: 380 },
        { pageId: 2, count: 30 },
      ]);
      expect(after.boxes).not.toContain("q_bears.order[1]");
      // Slot box 0 lost its last 3 slots and its table their entries, slot
      // box 1 lost all its slots and is gone, and slot box 2 lost the bytes
      // of its first 4 records and kept their entries as free slots.
      expect(after.slotBoxes).toEqual(
        new Map([
          [0, { slots: 380, size: 2 + 380 * 4 }],
          [2, { slots: 34, size: 2 + 34 * 2 + 30 * 2 }],
        ]),
      );
      expect(after.header.slotHigh).toBe(800);

      // 280 and 30 ids fit in a page at 75%: the two pages become one.
      await remove(0, 100);
      const merged = await check();
      expect(merged.header.pages).toEqual([{ pageId: 0, count: 310 }]);
      expect(merged.boxes).not.toContain("q_bears.order[2]");

      // The rest goes, and the list is its header again.
      await remove(0, 310);
      const empty = await check();
      expect(empty.boxes).toEqual(["q_bears.meta"]);
      expect(empty.header.pages).toEqual([]);
      // Every slot box is gone; `slotHigh` stays at the last one.
      expect(empty.header.slotHigh).toBe(766);
      expect(await insert(0, batch(0, 2, 2))).toEqual([766, 767]);
    },
  );

  test(
    "a remove from the last page merges it into its left neighbour",
    TIMEOUT,
    async () => {
      const { insert, remove, check } = await setup("bears", {
        size_hint: 2n,
        id_width: 4n,
      });
      for (let at = 0; at < 800; at += 200) {
        await insert(at, batch(at, 200, 2));
      }
      await insert(800, batch(800, 68, 2));
      const pages = async () => (await check()).header.pages;
      expect(await pages()).toEqual([
        { pageId: 0, count: 384 },
        { pageId: 1, count: 384 },
        { pageId: 2, count: 100 },
      ]);

      // 300 and 100 ids are more than a page at 75%: no merge.
      await remove(384, 84);
      expect(await pages()).toEqual([
        { pageId: 0, count: 384 },
        { pageId: 1, count: 300 },
        { pageId: 2, count: 100 },
      ]);

      await remove(700, 20);
      expect(await pages()).toEqual([
        { pageId: 0, count: 384 },
        { pageId: 1, count: 380 },
      ]);
    },
  );

  test(
    "moves in both directions, within a page and across pages, write no slot box",
    TIMEOUT,
    async () => {
      const { algod, appId, insert, move, check, state, idAt } = await setup(
        "bears",
        { size_hint: 2n, id_width: 4n },
      );
      for (let at = 0; at < 800; at += 200) {
        await insert(at, batch(at, 200, 2));
      }
      const slotBoxes = async () => {
        const names = (await check()).boxes.filter((box) =>
          box.includes(".slots["),
        );
        return Promise.all(
          names.map(
            async (box) =>
              (
                await algod
                  .getApplicationBoxByName(appId, new TextEncoder().encode(box))
                  .do()
              ).value,
          ),
        );
      };
      const before = await slotBoxes();

      const moves: Array<[number, number, number]> = [
        // Forward and backward within page 0.
        [5, 20, 3],
        [300, 10, 50],
        // Forward from page 0 into page 1, which splits.
        [100, 600, 150],
        // Backward from the last page to the head of the list.
        [700, 0, 90],
        // To the end of the list, and a move that changes nothing.
        [0, 799, 1],
        [40, 40, 10],
      ];
      for (const [from, to, n] of moves) {
        // The call names the boxes that `touched` predicts and no others.
        const { boxes } = touched("bears", await state(), {
          op: "move",
          from,
          to,
          n,
        });
        expect(boxes.filter((box) => box.includes(".slots["))).toEqual([]);
        const first = await idAt(from);
        await move(from, to, n);
        expect(await idAt(to)).toBe(first);
      }
      // The move into page 1 has split it: the list has issued a fourth page.
      expect((await check()).header.nextPageId).toBe(4);
      expect(await slotBoxes()).toEqual(before);

      const { client, creator } = await setup("wolves", {
        size_hint: 2n,
        id_width: 2n,
      });
      await expect(
        client.call.move({
          args: { name: "wolves", from: 0n, to: 0n, n: 1n },
          sender: creator,
        }),
      ).rejects.toThrow("ERR:OOB");
    },
  );

  test(
    "set grows and shrinks a record in its slot box, and spills it when the box has no room",
    TIMEOUT,
    async () => {
      const { client, creator, insert, set, removeId, check, get } =
        await setup("bears", { size_hint: 100n, id_width: 2n });
      const ids = await insert(0, batch(0, 10, 100));
      expect((await check()).slotBoxes.get(0)).toEqual({
        slots: 10,
        size: 2 + 20 + 1000,
      });

      // Every `set` has compared all the records with the model, so the
      // records after the one that changed still read correctly.
      await set(ids[3], record(50, 180));
      await set(ids[3], record(51, 20));
      await set(ids[0], NONE);
      await set(ids[9], record(52, 100));
      await set(ids[5], record(53, 1200));
      const grown = await check();
      expect(grown.slotBoxes.get(0)!.size).toBe(22 + 720 + 1200);
      expect(grown.spilled.size).toBe(0);
      expect(grown.order).toEqual(ids);

      // 200 more bytes pass the 2,048 of the slot box: the record spills.
      await set(ids[6], record(54, 300));
      const spilled = await check();
      expect([...spilled.spilled]).toEqual([ids[6]]);
      expect(spilled.boxes).toContain(`q_bears.spill[${ids[6]}]`);
      expect(spilled.slotBoxes.get(0)!.size).toBe(22 + 620 + 1200);
      expect(spilled.order).toEqual(ids);
      expect(await get(ids[6])).toEqual(record(54, 300));
      expect(await get(ids[7])).toEqual(record(7, 100));

      // A spilled record stays spilled, whatever its new length.
      await set(ids[6], record(55, 10));
      await set(ids[6], record(56, 3000));
      expect([...(await check()).spilled]).toEqual([ids[6]]);

      // Removing it by id deletes the spill box.
      await expect(
        client.call.remove_id({
          args: { name: "bears", id: BigInt(ids[6]), pos: 5n },
          sender: creator,
        }),
      ).rejects.toThrow("ERR:HINT");
      await removeId(ids[6], 6);
      const removed = await check();
      expect(removed.boxes).toEqual([
        "q_bears.meta",
        "q_bears.order[0]",
        "q_bears.slots[0]",
      ]);

      // The id is not live any more, and neither is one past the last.
      for (const id of [ids[6], 10, 5000]) {
        await expect(
          client.call.set({
            args: { name: "bears", id: BigInt(id), record: NONE },
            sender: creator,
          }),
        ).rejects.toThrow("ERR:DEAD");
      }
      await expect(
        client.call.set({
          args: { name: "wolves", id: 0n, record: NONE },
          sender: creator,
        }),
      ).rejects.toThrow("ERR:NEXIST");
    },
  );

  test("an insert reuses the free ids that it names", TIMEOUT, async () => {
    const { client, creator, model, insert, remove, check, firstFree } =
      await setup("bears", { size_hint: 8n, id_width: 2n });
    const sender = creator;
    await insert(0, batch(0, 20, 8));
    expect(await remove(5, 3)).toEqual([5, 6, 7]);
    expect(await firstFree(0)).toBe(5);

    // The ids come back in the order of `reuse`.
    expect(await insert(2, batch(100, 2, 8), [6, 5])).toEqual([6, 5]);
    // The first record takes the id of `reuse`, the others fresh ids.
    expect(await insert(0, batch(110, 3, 6), [7])).toEqual([7, 20, 21]);
    expect(await firstFree(0)).toBe(22);

    await expect(
      client.call.insert({
        args: {
          name: "bears",
          pos: 0n,
          records: encodeRun([NONE]),
          reuse: encodeIds([3], 2),
        },
        sender,
      }),
    ).rejects.toThrow("ERR:INUSE");
    // An id for each record, at most.
    await expect(
      client.call.insert({
        args: {
          name: "bears",
          pos: 0n,
          records: encodeRun([NONE]),
          reuse: encodeIds([30, 31], 2),
        },
        sender,
      }),
    ).rejects.toThrow("ERR:DATALEN");

    // An id above every live id is free too: the table of its slot box
    // grows to it over free slots, and fresh ids start after it.
    expect(await insert(0, [record(120, 9)], [40])).toEqual([40]);
    const grown = await check();
    expect(grown.header.slotHigh).toBe(41);
    expect(grown.slotBoxes.get(0)!.slots).toBe(41);
    expect(await firstFree(0)).toBe(22);
    expect(await insert(1, [record(121, 9)])).toEqual([41]);

    // Removing the last ids of the slot box takes the free slots before
    // them off the table.
    const at = (id: number) => model.items.findIndex((item) => item.id === id);
    await remove(at(41), 1);
    await remove(at(40), 1);
    const trimmed = await check();
    expect(trimmed.header.slotHigh).toBe(22);
    expect(trimmed.slotBoxes.get(0)!.slots).toBe(22);

    // A slot box of another number has no slots yet.
    expect(await firstFree(1)).toBe(22);
  });

  test("a list of 2-byte ids runs out of ids", TIMEOUT, async () => {
    const { client, creator, insert, check } = await setup("bears", {
      size_hint: 8n,
      id_width: 2n,
    });
    await insert(0, batch(0, 3, 8));
    // The last id of 2 bytes, taken by name.
    expect(await insert(3, [record(3, 8)], [65535])).toEqual([65535]);
    expect((await check()).header.slotHigh).toBe(65536);

    await expect(
      client.call.insert({
        args: {
          name: "bears",
          pos: 0n,
          records: encodeRun([record(4, 8)]),
          reuse: NONE,
        },
        sender: creator,
      }),
    ).rejects.toThrow("ERR:IDFULL");
    // The free ids below it are still there to reuse.
    expect(await insert(0, [record(4, 8)], [65534])).toEqual([65534]);
  });

  test("drop deletes a list in steps and leaves no box", TIMEOUT, async () => {
    const { algod, appId, client, creator, noop, insert, set, check } =
      await setup("bears", { size_hint: 30n, id_width: 4n });
    const sender = creator;
    for (let at = 0; at < 600; at += 100) {
      await insert(at, batch(at, 100, 30));
    }
    await insert(3, [record(700, 2500), record(701, 30)]);
    await insert(9, [record(702, 2100)]);
    await set(17, record(703, 1900));
    const { boxes, spilled } = await check();
    expect(spilled.size).toBe(3);
    expect(boxes.length).toBeGreaterThan(16);
    // Another list of the app, which the drop must leave alone.
    await client.call.create({
      args: { name: "bear", size_hint: 8n, id_width: 2n, record_type: "" },
      sender,
    });

    /** One call of `drop`: what it returns and how many boxes it deleted. */
    const step = async () => {
      const left = await boxNames(algod, appId, "q_bears.");
      const rest = await sendWith(
        algod,
        client.params.drop({ args: { name: "bears", max_boxes: 5n }, sender }),
        // A spill box of more than 2,048 bytes needs a second reference.
        { boxes: left, references: left.length + 3 },
        noop,
      );
      const after = await boxNames(algod, appId, "q_bears.");
      return { rest, deleted: left.length - after.length };
    };

    const first = await step();
    expect(first.rest).toBeGreaterThan(0n);
    expect(first.deleted).toBe(5);
    // A list that is being dropped is no list any more, and its name is
    // not free yet.
    await expect(
      client.call.count({ args: { name: "bears" }, sender }),
    ).rejects.toThrow("ERR:NEXIST");
    await expect(
      client.call.insert({
        args: {
          name: "bears",
          pos: 0n,
          records: encodeRun([NONE]),
          reuse: NONE,
        },
        sender,
      }),
    ).rejects.toThrow("ERR:NEXIST");
    await expect(
      client.call.create({
        args: { name: "bears", size_hint: 30n, id_width: 4n, record_type: "" },
        sender,
      }),
    ).rejects.toThrow("ERR:EXISTS");

    let steps = 1;
    let deleted = first.deleted;
    for (let rest = first.rest; rest > 0n; steps++) {
      const next = await step();
      rest = next.rest;
      deleted += next.deleted;
    }
    expect(deleted).toBe(boxes.length);
    expect(steps).toBe(Math.ceil(boxes.length / 5));
    expect(await boxNames(algod, appId)).toEqual(["q_bear.meta"]);

    // The name is free again.
    await client.call.create({
      args: { name: "bears", size_hint: 30n, id_width: 4n, record_type: "" },
      sender,
    });
    expect((await readList(algod, appId, "bears"))!.header.count).toBe(0);
    await expect(
      client.call.drop({ args: { name: "wolves", max_boxes: 5n }, sender }),
    ).rejects.toThrow("ERR:NEXIST");
  });

  test("drop passes the slot boxes that are not there", TIMEOUT, async () => {
    const { algod, appId, client, creator, insert, check } = await setup(
      "bears",
      { size_hint: 8n, id_width: 2n },
    );
    await insert(0, batch(0, 3, 8));
    // 153 ids to a slot box: id 1,000 is in slot box 6, and the slot boxes
    // 1 to 5 do not exist.
    await insert(3, [record(3, 8)], [1000]);
    expect((await check()).boxes).toEqual([
      "q_bears.meta",
      "q_bears.order[0]",
      "q_bears.slots[0]",
      "q_bears.slots[6]",
    ]);

    // A call looks at 3 boxes: the order page, slot box 6 and slot box 5,
    // which is not there; then slot boxes 4 to 2; then slot boxes 1 and 0
    // and the header.
    const drop = async () =>
      (
        await client.call.drop({
          args: { name: "bears", max_boxes: 3n },
          sender: creator,
        })
      ).returnValue;
    expect(await drop()).toBeGreaterThan(0n);
    expect(await boxNames(algod, appId)).toEqual([
      "q_bears.meta",
      "q_bears.slots[0]",
    ]);
    expect(await drop()).toBeGreaterThan(0n);
    expect(await boxNames(algod, appId)).toEqual([
      "q_bears.meta",
      "q_bears.slots[0]",
    ]);
    expect(await drop()).toBe(0n);
    expect(await boxNames(algod, appId)).toEqual([]);
  });

  test(
    "random inserts, removes, moves and sets match the model after every call",
    TIMEOUT,
    async () => {
      const rng = random(20261221);
      const { model, insert, remove, move, set, state } = await setup("bears", {
        size_hint: 16n,
        id_width: 4n,
      });
      const length = () => {
        const kind = rng.next();
        if (kind < 0.9) return rng.int(0, 40);
        if (kind < 0.98) return rng.int(300, 900);
        return rng.int(2040, 2600);
      };
      /** `n` records, cut so that the run fits in one argument. */
      const run = (n: number) => {
        const out: Uint8Array[] = [];
        let bytes = 0;
        for (let i = 0; i < n; i++) {
          const next = rng.bytes(length());
          if (bytes + 2 + next.length > 4000) break;
          bytes += 2 + next.length;
          out.push(next);
        }
        return out;
      };

      // Three order pages to start with.
      for (let i = 0; i < 4; i++) {
        await insert(
          model.count,
          Array.from({ length: 200 }, () => rng.bytes(rng.int(0, 30))),
        );
      }

      const seen = { reused: 0, spilled: 0, pages: new Set<number>() };
      let pageIds = (await state()).header.nextPageId;
      let splits = 0;
      for (let step = 0; step < 150; step++) {
        const list = await state();
        const count = model.count;
        const kind = rng.next();
        if (kind < 0.35 || count < 100) {
          const n = rng.next() < 0.15 ? rng.int(100, 200) : rng.int(1, 40);
          const fresh = run(n);
          // Some of the free ids below `slotHigh`, and now and then one
          // above it.
          const free: number[] = [];
          if (rng.next() < 0.4) {
            for (let id = 0; id < list.header.slotHigh; id++) {
              if (!list.records.has(id)) free.push(id);
            }
            if (rng.next() < 0.2) free.push(list.header.slotHigh + 7);
          }
          const reuse: number[] = [];
          while (reuse.length < Math.min(3, fresh.length) && free.length > 0) {
            reuse.push(...free.splice(rng.int(0, free.length - 1), 1));
          }
          seen.reused += reuse.length;
          const ids = await insert(rng.int(0, count), fresh, reuse);
          if (ids.slice(0, reuse.length).join() !== reuse.join()) {
            throw new Error(`reuse of ${reuse.join()} gave ${ids.join()}`);
          }
        } else if (kind < 0.6) {
          const n = Math.min(count, rng.int(1, 70));
          await remove(rng.int(0, count - n), n);
        } else if (kind < 0.8) {
          const n = Math.min(count, rng.int(1, 120));
          await move(rng.int(0, count - n), rng.int(0, count - n), n);
        } else {
          const { id } = model.items[rng.int(0, count - 1)];
          const next = rng.next() < 0.1 ? rng.int(500, 1500) : rng.int(0, 60);
          await set(id, rng.bytes(next));
        }
        const after = await state();
        seen.spilled = Math.max(seen.spilled, after.spilled.size);
        seen.pages.add(after.header.pageCount);
        if (after.header.nextPageId > pageIds) splits += 1;
        pageIds = after.header.nextPageId;
      }

      // The run has split and merged pages, spilled records and reused ids.
      expect(splits).toBeGreaterThan(2);
      expect(seen.pages.size).toBeGreaterThan(2);
      expect(seen.spilled).toBeGreaterThan(2);
      expect(seen.reused).toBeGreaterThan(10);
    },
  );
});
