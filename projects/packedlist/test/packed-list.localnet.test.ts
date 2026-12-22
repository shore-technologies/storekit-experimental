/**
 * The PackedList contract on a LocalNet (algod 4001, KMD 4002):
 *
 *   npx vitest run test/packed-list.localnet.test.ts
 */
import { describe, expect, test } from "vitest";
import { boxesOf, boxNames, encodeSlots, readList } from "../clients/layout.js";
import { concat, openList as setup, random } from "./harness.js";
import { measure } from "./measure.js";

const TIMEOUT = { timeout: 900_000 };

/** Record `n` of `length` bytes: the bytes depend on both. */
function record(n: number, length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (n * 31 + i * 7 + 1) & 0xff);
}

/** Records `from` to `from + n - 1`, each of `length` bytes. */
function batch(from: number, n: number, length: number): Uint8Array[] {
  return Array.from({ length: n }, (_, i) => record(from + i, length));
}

describe("PackedList on LocalNet", () => {
  test("a new list is a header and nothing else", TIMEOUT, async () => {
    const { algod, client, appId, creator, check } = await setup("scores", {
      max_box_size: 100n,
      value_size: 8n,
      value_schema: "(uint32,uint32)",
    });
    const sender = creator;

    const { header, boxes } = await check();
    expect(header).toEqual({
      version: 1,
      valueSize: 8,
      // 12 records of 8 bytes fit in 100.
      valuesPerBox: 12,
      high: 0,
      holes: 0,
      valueSchema: "(uint32,uint32)",
    });
    expect(boxes).toEqual(["p_scores.meta"]);

    const named = (name: string) => ({ args: { name }, sender });
    expect((await client.call.exists(named("scores"))).returnValue).toBe(true);
    expect((await client.call.exists(named("score"))).returnValue).toBe(false);
    expect((await client.call.count(named("scores"))).returnValue).toBe(0n);
    expect((await client.call.meta(named("scores"))).returnValue).toEqual({
      valueSize: 8n,
      valuesPerBox: 12n,
      high: 0n,
      holes: 0n,
      valueSchema: "(uint32,uint32)",
    });
    expect(await readList(algod, appId, "score")).toBeUndefined();
  });

  test(
    "appends fill data boxes in order, and records read and overwrite by index",
    TIMEOUT,
    async () => {
      const { client, creator, append, set, get, check } = await setup(
        "scores",
        { max_box_size: 64n, value_size: 8n },
      );
      const sender = creator;

      expect(await append(batch(0, 3, 8))).toBe(3);
      // The last box fills up, then new boxes.
      expect(await append(batch(3, 20, 8))).toBe(23);
      expect(await append([])).toBe(23);
      const { dataBoxes, boxes } = await check();
      expect(dataBoxes).toEqual([64, 64, 56]);
      // The header and the records, nothing else.
      expect(boxes).toEqual([
        "p_scores.meta",
        "p_scores[0]",
        "p_scores[1]",
        "p_scores[2]",
      ]);

      expect(await get(0)).toEqual(record(0, 8));
      expect(await get(22)).toEqual(record(22, 8));
      await set(1, record(100, 8));
      await set(22, record(101, 8));
      expect(await get(1)).toEqual(record(100, 8));
      expect(await get(22)).toEqual(record(101, 8));
      expect(await get(21)).toEqual(record(21, 8));

      const at = async (index: bigint) =>
        (await client.call.locate({ args: { name: "scores", index }, sender }))
          .returnValue;
      expect(await at(0n)).toEqual([0n, 0n]);
      expect(await at(9n)).toEqual([1n, 8n]);
      expect(await at(22n)).toEqual([2n, 48n]);
      expect(
        (await client.call.count({ args: { name: "scores" }, sender }))
          .returnValue,
      ).toBe(23n);
    },
  );

  test(
    "a remove flags the slot: no data box changes and every other index stays",
    TIMEOUT,
    async () => {
      const { append, remove, get, isLive, check } = await setup("scores", {
        max_box_size: 64n,
        value_size: 8n,
      });
      await append(batch(0, 20, 8));
      const before = await check();
      expect(before.bitmaps.size).toBe(0);

      for (const index of [0, 7, 8, 19]) await remove(index);
      // `remove` has compared the list with the model after each call: the
      // data boxes hold the bytes that they held, deleted records included.
      const after = await check();
      expect(after.dataBoxes).toEqual(before.dataBoxes);
      expect(after.header.high).toBe(20);
      expect(after.header.holes).toBe(4);
      // One bit for each slot, the first slot in the highest bit: slots 0
      // and 7, slot 8, slot 19.
      expect(after.bitmaps).toEqual(
        new Map([[0, Uint8Array.of(0b10000001, 0b10000000, 0b00010000)]]),
      );
      expect(after.boxes).toContain("p_scores.free[0]");

      for (const index of [1, 6, 9, 18]) {
        expect(await get(index)).toEqual(record(index, 8));
        expect(await isLive(index)).toBe(true);
      }
      for (const index of [0, 7, 8, 19, 20, 1000]) {
        expect(await isLive(index)).toBe(false);
      }
    },
  );

  test(
    "appends after removes land at the end and reclaim nothing",
    TIMEOUT,
    async () => {
      const { append, remove, check } = await setup("scores", {
        max_box_size: 64n,
        value_size: 8n,
      });
      await append(batch(0, 12, 8));
      await remove(2);
      await remove(11);
      const before = await check();

      // The first new index is the old `high`.
      expect(await append(batch(12, 6, 8))).toBe(18);
      const after = await check();
      expect(after.header.holes).toBe(2);
      expect(after.slots[2].deleted).toBe(true);
      expect(after.slots[11].deleted).toBe(true);
      expect(after.bitmaps).toEqual(before.bitmaps);
      expect(after.dataBoxes).toEqual([64, 64, 16]);
    },
  );

  test(
    "an insert writes into the deleted slots that it names",
    TIMEOUT,
    async () => {
      const { append, remove, insert, get, check } = await setup("scores", {
        max_box_size: 64n,
        value_size: 8n,
      });
      await append(batch(0, 20, 8));
      for (const index of [3, 9, 17]) await remove(index);
      const before = await check();

      await insert([17, 3], batch(50, 2, 8));
      expect(await get(17)).toEqual(record(50, 8));
      expect(await get(3)).toEqual(record(51, 8));
      const after = await check();
      expect(after.dataBoxes).toEqual(before.dataBoxes);
      expect(after.header.holes).toBe(1);
      // The bitmap box is as long as its last set bit needs: slot 9.
      expect(after.bitmaps).toEqual(
        new Map([[0, Uint8Array.of(0, 0b01000000)]]),
      );

      // With its last bit clear, the bitmap box goes.
      await insert([9], [record(52, 8)]);
      const full = await check();
      expect(full.bitmaps.size).toBe(0);
      expect(full.boxes).not.toContain("p_scores.free[0]");
      expect(full.header.holes).toBe(0);
    },
  );

  test(
    "compact fills the holes that it names from the end and returns the moves",
    TIMEOUT,
    async () => {
      const { append, remove, compact, get, check } = await setup("scores", {
        max_box_size: 64n,
        value_size: 8n,
      });
      await append(batch(0, 30, 8));
      for (const index of [1, 4, 6]) await remove(index);
      expect((await check()).dataBoxes).toEqual([64, 64, 64, 48]);

      // `compact` has compared the moves and the list with the model.
      const moves = await compact([4, 1, 6]);
      expect(moves).toEqual([
        [29, 4],
        [28, 1],
        [27, 6],
      ]);
      expect(await get(4)).toEqual(record(29, 8));
      expect(await get(1)).toEqual(record(28, 8));
      expect(await get(6)).toEqual(record(27, 8));
      const after = await check();
      // The list is shorter by the number of holes, and has no bitmap box.
      expect(after.header.high).toBe(27);
      expect(after.header.holes).toBe(0);
      expect(after.dataBoxes).toEqual([64, 64, 64, 24]);
      expect(after.bitmaps.size).toBe(0);
    },
  );

  test(
    "compact passes a hole that a trim has dropped already",
    TIMEOUT,
    async () => {
      const { append, remove, compact, check } = await setup("scores", {
        max_box_size: 64n,
        value_size: 8n,
      });
      await append(batch(0, 20, 8));
      for (const index of [2, 17, 18, 19]) await remove(index);

      // The slots 17 to 19 are at the end: the trim of the call drops them
      // before any move. The record of slot 16 fills slot 2, and with it
      // gone the list ends at slot 15.
      expect(await compact([19, 2, 17])).toEqual([[16, 2]]);
      const after = await check();
      expect(after.header.high).toBe(16);
      expect(after.header.holes).toBe(0);
      expect(after.dataBoxes).toEqual([64, 64]);

      // No slot to fill: the call is a trim.
      await remove(15);
      expect(await compact([])).toEqual([]);
      expect((await check()).header.high).toBe(15);
    },
  );

  test(
    "trim drops a deleted run at the end, one data box in a step",
    TIMEOUT,
    async () => {
      const { append, remove, trim, check } = await setup("scores", {
        max_box_size: 64n,
        value_size: 8n,
      });
      await append(batch(0, 30, 8));
      // A hole that is not at the end, and a run of 21 slots that is.
      await remove(3);
      for (let index = 9; index < 30; index++) await remove(index);
      expect((await check()).dataBoxes).toEqual([64, 64, 64, 48]);

      expect(await trim(1)).toBe(24);
      expect((await check()).dataBoxes).toEqual([64, 64, 64]);
      expect(await trim(2)).toBe(9);
      const after = await check();
      expect(after.dataBoxes).toEqual([64, 8]);
      // No live record moved, and the hole in the middle is still a hole.
      expect(after.header.holes).toBe(1);
      expect(after.bitmaps).toEqual(new Map([[0, Uint8Array.of(0b00010000)]]));
      expect(await trim(5)).toBe(9);
    },
  );

  test(
    "removing every record and trimming leaves an empty list that takes appends",
    TIMEOUT,
    async () => {
      const { append, remove, trim, get, check } = await setup("scores", {
        max_box_size: 64n,
        value_size: 8n,
      });
      await append(batch(0, 12, 8));
      for (let index = 0; index < 12; index++) await remove(index);
      expect(await trim(4)).toBe(0);
      const empty = await check();
      expect(empty.boxes).toEqual(["p_scores.meta"]);
      expect(empty.header).toMatchObject({ high: 0, holes: 0 });

      expect(await append(batch(20, 3, 8))).toBe(3);
      expect(await get(0)).toEqual(record(20, 8));
    },
  );

  test(
    "a record reads from a data box larger than 4,096 bytes",
    TIMEOUT,
    async () => {
      // Every call rides with a call of `noop` that buys I/O budget: a box
      // of 12,000 bytes needs six references' worth.
      const { append, set, remove, get, check } = await setup(
        "pages",
        { max_box_size: 32768n, value_size: 1000n },
        1,
        true,
      );
      for (let at = 0; at < 12; at += 4) await append(batch(at, 4, 1000));
      expect((await check()).dataBoxes).toEqual([12000]);

      expect(await get(0)).toEqual(record(0, 1000));
      expect(await get(11)).toEqual(record(11, 1000));
      await set(10, record(50, 1000));
      await remove(4);
      expect(await get(10)).toEqual(record(50, 1000));
    },
  );

  test(
    "a list grows past 2,032 data boxes, and a read costs the same at any index",
    TIMEOUT,
    async () => {
      // One record to a data box. Fifteen calls of `noop` carry the box
      // references of an append of 120 boxes.
      const { algod, client, creator, append, get, check } = await setup(
        "scores",
        { max_box_size: 8n, value_size: 8n },
        15,
      );
      for (let at = 0; at < 2040; at += 120) {
        await append(batch(at, 120, 8));
      }
      const { dataBoxes, boxes } = await check();
      expect(dataBoxes.length).toBe(2040);
      expect(boxes.length).toBe(2041);
      expect(await get(0)).toEqual(record(0, 8));
      expect(await get(2039)).toEqual(record(2039, 8));

      const cost = async (index: bigint) =>
        (
          await measure(
            algod,
            client.params.get({
              args: { name: "scores", index },
              sender: creator,
            }),
          )
        ).opcodes;
      // The number of the data box is written in decimal: a digit more in
      // it is the only thing that a higher index costs.
      const first = await cost(0n);
      const last = await cost(2039n);
      expect(await cost(1000n)).toBe(last);
      expect(await cost(9n)).toBe(first);
      expect(last - first).toBeLessThan(100);
      expect(last).toBeLessThan(300);
    },
  );

  test(
    "deleted flags on both sides of slot 16,384 are in two bitmap boxes",
    TIMEOUT,
    async () => {
      const { append, remove, insert, get, isLive, check } = await setup(
        "bytes",
        { max_box_size: 2048n, value_size: 1n },
      );
      for (let at = 0; at < 16400; at += 4000) {
        const n = Math.min(4000, 16400 - at);
        await append(batch(at, n, 1));
      }
      for (const index of [5, 16383, 16384, 16390]) await remove(index);

      const flagged = await check();
      expect([...flagged.bitmaps.keys()].sort()).toEqual([0, 1]);
      // Slot 16,383 is the last bit of a bitmap box of 2,048 bytes.
      expect(flagged.bitmaps.get(0)!.length).toBe(2048);
      expect(flagged.bitmaps.get(0)![2047]).toBe(0b00000001);
      expect(flagged.bitmaps.get(1)).toEqual(Uint8Array.of(0b10000010));
      for (const index of [5, 16383, 16384, 16390]) {
        expect(await isLive(index)).toBe(false);
      }
      for (const index of [4, 16382, 16385, 16399]) {
        expect(await isLive(index)).toBe(true);
        expect(await get(index)).toEqual(record(index, 1));
      }

      // With slot 16,383 in use again, bitmap box 0 is as long as slot 5
      // needs; bitmap box 1 goes with its last bit.
      await insert([16383, 16390, 16384], batch(100, 3, 1));
      const after = await check();
      expect(after.bitmaps).toEqual(new Map([[0, Uint8Array.of(0b00000100)]]));
      expect(await get(16384)).toEqual(record(102, 1));
    },
  );

  test(
    "a trim across slot 16,384 clears the flags in both bitmap boxes",
    TIMEOUT,
    async () => {
      // Data boxes of 2,047 slots: data box 8 starts at slot 16,376, so
      // its slots are on both sides of slot 16,384.
      const { append, remove, trim, check } = await setup("bytes", {
        max_box_size: 2047n,
        value_size: 1n,
      });
      for (let at = 0; at < 16400; at += 4000) {
        const n = Math.min(4000, 16400 - at);
        await append(batch(at, n, 1));
      }
      for (let index = 16370; index < 16400; index++) await remove(index);
      const flagged = await check();
      expect(flagged.bitmaps.get(0)!.length).toBe(2048);
      expect(flagged.bitmaps.get(1)).toEqual(Uint8Array.of(0xff, 0xff));

      // Data box 8 goes with its 24 slots, and bitmap box 1 with it.
      expect(await trim(1)).toBe(16376);
      const first = await check();
      expect([...first.bitmaps.keys()]).toEqual([0]);
      expect(first.bitmaps.get(0)!.length).toBe(2047);
      expect(first.dataBoxes.length).toBe(8);

      // The last six slots of data box 7 go, and the last flags with them.
      expect(await trim(1)).toBe(16370);
      const second = await check();
      expect(second.bitmaps.size).toBe(0);
      expect(second.header.holes).toBe(0);
      expect(second.dataBoxes[7]).toBe(2041);
    },
  );

  test("two lists of one app share no box", TIMEOUT, async () => {
    const { algod, appId, client, creator, append, remove, check } =
      await setup("scores", { max_box_size: 64n, value_size: 8n });
    const sender = creator;
    await client.call.create({
      args: {
        name: "score",
        max_box_size: 16n,
        value_size: 4n,
        value_schema: "",
      },
      sender,
    });
    await append(batch(0, 10, 8));
    await remove(1);
    await client.call.append({
      args: { name: "score", data: concat(batch(7, 5, 4)) },
      sender,
    });

    await check();
    const other = await readList(algod, appId, "score");
    expect(other!.header.high).toBe(5);
    expect(other!.boxes).toEqual(["p_score.meta", "p_score[0]", "p_score[1]"]);
    // The boxes of a slot follow from its index and the header.
    expect(boxesOf("scores", { valuesPerBox: 8 }, 9)).toEqual([
      "p_scores.meta",
      "p_scores[1]",
      "p_scores.free[0]",
    ]);
  });

  test("drop deletes a list in steps and leaves no box", TIMEOUT, async () => {
    const { algod, appId, client, creator, append, remove, check } =
      await setup("scores", { max_box_size: 64n, value_size: 8n }, 1);
    const sender = creator;
    await append(batch(0, 100, 8));
    for (const index of [0, 50, 99]) await remove(index);
    const { boxes } = await check();
    // The header, 13 data boxes and a bitmap box.
    expect(boxes.length).toBe(15);
    // Another list of the app, which the drop must leave alone.
    await client.call.create({
      args: {
        name: "score",
        max_box_size: 16n,
        value_size: 4n,
        value_schema: "",
      },
      sender,
    });

    const drop = async () =>
      (
        await client.call.drop({
          args: { name: "scores", max_boxes: 6n },
          sender,
        })
      ).returnValue;
    const left = () => boxNames(algod, appId, "p_scores.", "p_scores[");

    expect(await drop()).toBeGreaterThan(0n);
    expect((await left()).length).toBe(9);
    // A list that is being dropped is no list any more, and its name is
    // not free yet.
    await expect(
      client.call.count({ args: { name: "scores" }, sender }),
    ).rejects.toThrow("ERR:NEXIST");
    await expect(
      client.call.append({
        args: { name: "scores", data: record(0, 8) },
        sender,
      }),
    ).rejects.toThrow("ERR:NEXIST");
    await expect(
      client.call.create({
        args: {
          name: "scores",
          max_box_size: 64n,
          value_size: 8n,
          value_schema: "",
        },
        sender,
      }),
    ).rejects.toThrow("ERR:EXISTS");

    expect(await drop()).toBeGreaterThan(0n);
    expect((await left()).length).toBe(3);
    expect(await drop()).toBe(0n);
    expect(await boxNames(algod, appId)).toEqual(["p_score.meta"]);

    // The name is free again.
    await client.call.create({
      args: {
        name: "scores",
        max_box_size: 64n,
        value_size: 8n,
        value_schema: "",
      },
      sender,
    });
    await expect(
      client.call.drop({ args: { name: "wolves", max_boxes: 6n }, sender }),
    ).rejects.toThrow("ERR:NEXIST");
  });

  test("calls that cannot be done fail with their error", TIMEOUT, async () => {
    const { client, creator, append, remove } = await setup("scores", {
      max_box_size: 64n,
      value_size: 8n,
    });
    const sender = creator;
    const create = (max_box_size: bigint, value_size: bigint) =>
      client.call.create({
        args: { name: "wolves", max_box_size, value_size, value_schema: "" },
        sender,
      });
    const on = (name: string, index: bigint) => ({
      args: { name, index },
      sender,
    });

    await expect(
      client.call.create({
        args: {
          name: "scores",
          max_box_size: 64n,
          value_size: 8n,
          value_schema: "",
        },
        sender,
      }),
    ).rejects.toThrow("ERR:EXISTS");
    // A record of no bytes, of more than 4,096, or larger than the box,
    // and a box larger than a box can be.
    await expect(create(64n, 0n)).rejects.toThrow("ERR:SIZE");
    await expect(create(8192n, 4097n)).rejects.toThrow("ERR:SIZE");
    await expect(create(8n, 16n)).rejects.toThrow("ERR:SIZE");
    await expect(create(32769n, 8n)).rejects.toThrow("ERR:SIZE");

    await expect(
      client.call.count({ args: { name: "wolves" }, sender }),
    ).rejects.toThrow("ERR:NEXIST");
    await expect(
      client.call.append({
        args: { name: "wolves", data: record(0, 8) },
        sender,
      }),
    ).rejects.toThrow("ERR:NEXIST");
    await expect(client.call.get(on("wolves", 0n))).rejects.toThrow(
      "ERR:NEXIST",
    );

    await append(batch(0, 10, 8));
    await remove(4);
    // Data that is not whole records.
    await expect(
      client.call.append({
        args: { name: "scores", data: record(0, 12) },
        sender,
      }),
    ).rejects.toThrow("ERR:DATALEN");
    await expect(
      client.call.set({
        args: { name: "scores", index: 0n, value: record(0, 7) },
        sender,
      }),
    ).rejects.toThrow("ERR:DATALEN");
    await expect(
      client.call.insert({
        args: {
          name: "scores",
          slots: encodeSlots([4]),
          data: record(0, 16),
        },
        sender,
      }),
    ).rejects.toThrow("ERR:DATALEN");

    // A deleted slot, and an index at or past `high`.
    await expect(client.call.get(on("scores", 4n))).rejects.toThrow("ERR:DLTD");
    await expect(client.call.remove(on("scores", 4n))).rejects.toThrow(
      "ERR:DLTD",
    );
    await expect(
      client.call.set({
        args: { name: "scores", index: 4n, value: record(0, 8) },
        sender,
      }),
    ).rejects.toThrow("ERR:DLTD");
    await expect(client.call.get(on("scores", 10n))).rejects.toThrow("ERR:OOB");
    await expect(client.call.remove(on("scores", 10n))).rejects.toThrow(
      "ERR:OOB",
    );
    await expect(client.call.locate(on("scores", 10n))).rejects.toThrow(
      "ERR:OOB",
    );
    await expect(
      client.call.set({
        args: { name: "scores", index: 10n, value: record(0, 8) },
        sender,
      }),
    ).rejects.toThrow("ERR:OOB");

    // A live slot named for reuse or for compaction.
    await expect(
      client.call.insert({
        args: { name: "scores", slots: encodeSlots([3]), data: record(0, 8) },
        sender,
      }),
    ).rejects.toThrow("ERR:INUSE");
    await expect(
      client.call.compact({
        args: { name: "scores", slots: encodeSlots([3]) },
        sender,
      }),
    ).rejects.toThrow("ERR:INUSE");
    await expect(
      client.call.insert({
        args: { name: "scores", slots: encodeSlots([10]), data: record(0, 8) },
        sender,
      }),
    ).rejects.toThrow("ERR:OOB");
  });

  test(
    "random appends, removes, inserts, sets, trims and compactions match the model after every call",
    TIMEOUT,
    async () => {
      const rng = random(20261221);
      // Two calls of `noop` ride with every call for its box references.
      const { model, append, remove, insert, set, trim, compact } = await setup(
        "scores",
        { max_box_size: 64n, value_size: 4n },
        2,
      );
      const records = (n: number) =>
        Array.from({ length: n }, () => rng.bytes(4));

      await append(records(100));
      const seen = { inserts: 0, moves: 0, trimmed: 0, skipped: 0 };
      for (let step = 0; step < 200; step++) {
        const live = model.indexes(false);
        const holes = model.indexes(true);
        const kind = rng.next();
        if (kind < 0.2 || live.length < 20) {
          await append(records(rng.int(1, 40)));
        } else if (kind < 0.5) {
          // Now and then the last records, so that a trim has work.
          if (rng.next() < 0.4) {
            for (const index of live.slice(-rng.int(1, 3))) await remove(index);
          } else {
            await remove(rng.pick(live, 1)[0]);
          }
        } else if (kind < 0.65 && holes.length > 0) {
          const slots = rng.pick(holes, rng.int(1, 5));
          await insert(slots, records(slots.length));
          seen.inserts += slots.length;
        } else if (kind < 0.75) {
          await set(rng.pick(live, 1)[0], rng.bytes(4));
        } else if (kind < 0.85) {
          const before = model.high;
          seen.trimmed += before - (await trim(rng.int(1, 3)));
        } else if (holes.length > 0) {
          const slots = rng.pick(holes, rng.int(1, 5));
          const moves = await compact(slots);
          seen.moves += moves.length;
          seen.skipped += slots.length - moves.length;
        }
      }

      // The run has reused slots, moved records, trimmed the end and
      // passed holes that a trim had dropped.
      expect(seen.inserts).toBeGreaterThan(10);
      expect(seen.moves).toBeGreaterThan(10);
      expect(seen.trimmed).toBeGreaterThan(5);
      expect(seen.skipped).toBeGreaterThan(0);
    },
  );
});
