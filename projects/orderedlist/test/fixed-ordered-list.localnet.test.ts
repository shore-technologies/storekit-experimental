import { describe, expect, test } from "vitest";
import { BOX_SIZE, freeIds } from "../clients/layout.js";
import { openFixedList, sendWith } from "./harness.js";

const TIMEOUT = { timeout: 600_000 };

function record(value: number, size: number): Uint8Array {
  return Uint8Array.from(
    { length: size },
    (_, i) => (value * 29 + i * 11) & 0xff,
  );
}

describe("FixedOrderedList on LocalNet", () => {
  test.each([
    [8, 2],
    [8, 4],
    [16, 2],
    [16, 4],
  ])(
    "%i-byte records and %i-byte ids span slot boxes and read by id and position",
    TIMEOUT,
    async (size, idWidth) => {
      const { client, creator, insert, get, idAt, getAt, check } =
        await openFixedList("fixed", {
          record_size: BigInt(size),
          id_width: BigInt(idWidth),
        });
      const slotsPerBox = Math.floor(16384 / (8 * size + 1));
      const records = Array.from({ length: slotsPerBox + 1 }, (_, i) =>
        record(i, size),
      );
      const ids = await insert(0, records);
      expect(ids).toEqual(records.map((_, i) => i));

      const state = await check();
      expect(state.header.layout).toBe(2);
      expect(state.header.recordSize).toBe(size);
      expect(state.header.slotsPerBox).toBe(slotsPerBox);
      expect(state.header.count).toBe(records.length);
      expect([...state.slotBoxes.values()].map((box) => box.size)).toEqual([
        BOX_SIZE,
        Math.ceil(slotsPerBox / 8) + size,
      ]);
      expect(state.boxes.every((name) => name.startsWith("q_fixed."))).toBe(
        true,
      );
      expect(state.boxes.some((name) => name.includes(".spill["))).toBe(false);

      for (const pos of [
        0,
        Math.floor(slotsPerBox / 2),
        slotsPerBox - 1,
        slotsPerBox,
      ]) {
        expect(await idAt(pos)).toBe(ids[pos]);
        expect(await get(ids[pos])).toEqual(records[pos]);
        expect(await getAt(pos)).toEqual(records[pos]);
      }
      expect(
        (await client.call.count({ args: { name: "fixed" }, sender: creator }))
          .returnValue,
      ).toBe(BigInt(records.length));
    },
  );

  test("record sizes at the limits fit their slot boxes", TIMEOUT, async () => {
    const oneByte = await openFixedList("one", {
      record_size: 1n,
      id_width: 2n,
    });
    const oneByteSpb = Math.floor(16384 / 9);
    await oneByte.insert(
      0,
      Array.from({ length: 10 }, (_, i) => record(i, 1)),
    );
    expect((await oneByte.check()).header.slotsPerBox).toBe(oneByteSpb);

    const largest = await openFixedList("largest", {
      record_size: 2047n,
      id_width: 2n,
    });
    await largest.insert(0, [record(1, 2047), record(2, 2047)]);
    const state = await largest.check();
    expect(state.header.slotsPerBox).toBe(1);
    expect([...state.slotBoxes.values()].map((box) => box.size)).toEqual([
      BOX_SIZE,
      BOX_SIZE,
    ]);
  });

  test(
    "invalid sizes, malformed runs and invalid reads fail",
    TIMEOUT,
    async () => {
      const { client, creator } = await openFixedList("errors", {
        record_size: 8n,
        id_width: 4n,
      });
      const create = (name: string, recordSize: bigint) =>
        client.call.create({
          args: {
            name,
            record_size: recordSize,
            id_width: 4n,
            record_type: "",
          },
          sender: creator,
        });
      await expect(create("errors", 8n)).rejects.toThrow("ERR:EXISTS");
      await expect(create("zero", 0n)).rejects.toThrow("ERR:SIZE");
      await expect(create("large", 2048n)).rejects.toThrow("ERR:SIZE");
      await expect(
        client.call.insert({
          args: {
            name: "errors",
            pos: 0n,
            records: new Uint8Array(7),
            reuse: new Uint8Array(),
          },
          sender: creator,
        }),
      ).rejects.toThrow("ERR:DATALEN");
      await expect(
        client.call.get({ args: { name: "errors", id: 0n }, sender: creator }),
      ).rejects.toThrow("ERR:DEAD");
      await expect(
        client.call.get_at({
          args: { name: "errors", pos: 0n },
          sender: creator,
        }),
      ).rejects.toThrow("ERR:OOB");
      const fixed = await openFixedList("invalid-write", {
        record_size: 8n,
        id_width: 2n,
      });
      await fixed.insert(0, [record(1, 8)]);
      await expect(fixed.insert(1, [record(2, 8)], [0])).rejects.toThrow(
        "ERR:INUSE",
      );
      await expect(fixed.set(0, new Uint8Array(7))).rejects.toThrow(
        "ERR:DATALEN",
      );
    },
  );

  test(
    "insert, reuse, remove, move, set and stepwise drop",
    TIMEOUT,
    async () => {
      const fixed = await openFixedList("mutate", {
        record_size: 8n,
        id_width: 2n,
      });
      await fixed.insert(
        0,
        Array.from({ length: 40 }, (_, i) => record(i, 8)),
      );
      const before = await fixed.check();
      const boxSize = before.slotBoxes.get(0)?.size;

      await fixed.remove(8, 4);
      let state = await fixed.check();
      expect(state.slotBoxes.get(0)?.size).toBe(boxSize);
      const reuse = freeIds(state, 4);
      expect(reuse).toEqual([8, 9, 10, 11]);
      const firstFree = await sendWith(
        fixed.algod,
        fixed.client.params.first_free({
          args: { name: "mutate", slot_box: 0n },
          sender: fixed.creator,
        }),
        { boxes: ["q_mutate.meta", "q_mutate.slots[0]"], references: 2 },
        fixed.noop,
      );
      expect(Number(firstFree)).toBe(reuse[0]);

      const reusedRecords = Array.from({ length: 4 }, (_, i) =>
        record(100 + i, 8),
      );
      expect(await fixed.insert(2, reusedRecords, reuse)).toEqual(reuse);
      const newIds = await fixed.insert(20, [record(200, 8), record(201, 8)]);
      expect(newIds).toEqual([40, 41]);
      await fixed.set(20, record(999, 8));
      await fixed.move(0, 15, 3);

      state = await fixed.check();
      expect(state.records.get(20)).toEqual(record(999, 8));
      const highId = Math.max(...state.order);
      const highPos = state.order.indexOf(highId);
      await fixed.remove(highPos, 1);
      state = await fixed.check();
      expect(state.header.slotHigh).toBe(highId);
      expect(state.slotBoxes.get(0)?.size).toBe(
        Math.ceil(state.header.slotsPerBox / 8) + highId * 8,
      );
      expect(await fixed.insert(0, [record(300, 8)], [highId])).toEqual([
        highId,
      ]);
      state = await fixed.check();
      expect(state.header.slotHigh).toBe(highId + 1);

      await fixed.remove(0, state.order.length);
      state = await fixed.check();
      expect(state.slotBoxes.size).toBe(0);
      expect(state.header.count).toBe(0);
      expect(await fixed.drop(1)).toBe(0);
      expect(
        (await fixed.algod.getApplicationBoxes(fixed.appId).do()).boxes,
      ).toHaveLength(0);
    },
  );

  test("splits a full order page when inserting a run", TIMEOUT, async () => {
    const fixed = await openFixedList("split", {
      record_size: 8n,
      id_width: 2n,
    });
    let count = 0;
    for (const n of [250, 250, 260]) {
      await fixed.insert(
        count,
        Array.from({ length: n }, (_, i) => record(count + i, 8)),
      );
      count += n;
    }
    expect((await fixed.check()).header.pageCount).toBe(1);
    const inserted = await fixed.insert(
      0,
      Array.from({ length: 300 }, (_, i) => record(2000 + i, 8)),
    );
    const state = await fixed.check();
    expect(state.header.pageCount).toBe(2);
    expect(state.order.slice(0, inserted.length)).toEqual(inserted);
    expect(state.records.get(inserted[0])).toEqual(record(2000, 8));
  });

  test("randomized mutations match the reference model", TIMEOUT, async () => {
    const fixed = await openFixedList("random", {
      record_size: 8n,
      id_width: 4n,
    });
    const rand = (seed: number) => {
      let state = seed >>> 0;
      return (min: number, max: number) => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return min + (state % (max - min + 1));
      };
    };
    const next = rand(90210);
    await fixed.insert(
      0,
      Array.from({ length: 12 }, (_, i) => record(i, 8)),
    );

    for (let step = 0; step < 24; step++) {
      const state = await fixed.check();
      const action = next(0, 99);
      if (state.order.length < 3 || action < 40) {
        const n = next(1, 3);
        const reuse = freeIds(state, n);
        const pos = next(0, state.order.length);
        await fixed.insert(
          pos,
          Array.from({ length: n }, (_, i) => record(1000 + step * 3 + i, 8)),
          reuse,
        );
      } else if (action < 65) {
        const pos = next(0, state.order.length - 1);
        const n = next(1, Math.min(3, state.order.length - pos));
        await fixed.remove(pos, n);
      } else if (action < 85) {
        const from = next(0, state.order.length - 1);
        const n = next(1, Math.min(3, state.order.length - from));
        await fixed.move(from, next(0, state.order.length - n), n);
      } else {
        const id = [...state.records.keys()][next(0, state.records.size - 1)];
        await fixed.set(id, record(2000 + step, 8));
      }
    }
    const state = await fixed.check();
    expect(state.order).toHaveLength(fixed.model.count);
    await fixed.drop(1);
    expect(
      (await fixed.algod.getApplicationBoxes(fixed.appId).do()).boxes,
    ).toHaveLength(0);
  });

  test(
    "drops order pages and slot boxes in bounded calls",
    TIMEOUT,
    async () => {
      const fixed = await openFixedList("drop", {
        record_size: 8n,
        id_width: 4n,
      });
      await fixed.insert(
        0,
        Array.from({ length: 200 }, (_, i) => record(i, 8)),
      );
      await fixed.insert(
        200,
        Array.from({ length: 100 }, (_, i) => record(i, 8)),
      );
      const state = await fixed.check();
      let pages = state.header.pages.map(({ pageId }) => pageId);
      let slotHigh = state.header.slotHigh;
      const dropOne = async (): Promise<number> => {
        const boxes = [`q_drop.meta`];
        if (pages.length > 0) {
          boxes.push(`q_drop.order[${pages.pop()}]`);
        } else if (slotHigh > 0) {
          const slotBox = Math.floor((slotHigh - 1) / state.header.slotsPerBox);
          boxes.push(`q_drop.slots[${slotBox}]`);
          slotHigh = slotBox * state.header.slotsPerBox;
        }
        return Number(
          await sendWith(
            fixed.algod,
            fixed.client.params.drop({
              args: { name: "drop", max_boxes: 1n },
              sender: fixed.creator,
            }),
            { boxes, references: boxes.length },
            fixed.noop,
          ),
        );
      };
      let rest = await dropOne();
      await expect(
        sendWith(
          fixed.algod,
          fixed.client.params.exists({
            args: { name: "drop" },
            sender: fixed.creator,
          }),
          { boxes: ["q_drop.meta"], references: 1 },
          fixed.noop,
        ),
      ).rejects.toThrow("ERR:NEXIST");
      while (rest > 0) rest = await dropOne();
      expect(
        (await fixed.algod.getApplicationBoxes(fixed.appId).do()).boxes,
      ).toHaveLength(0);
    },
  );
});
