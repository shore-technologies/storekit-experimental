/**
 * The OrderedListJanitor contract on a LocalNet (algod 4001, KMD 4002):
 *
 *   npx vitest run test/janitor.localnet.test.ts
 */
import { TransactionComposer } from "@algosdk/transaction-composer";
import { describe, expect, test } from "vitest";
import { OrderedListJanitorClient } from "../clients/janitor/index.js";
import { openFixedList, openList } from "./harness.js";

const TIMEOUT = { timeout: 600_000 };
const encoder = new TextEncoder();

/** Record `n` of `length` bytes: the bytes depend on both. */
function record(n: number, length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (n * 31 + i * 7 + 1) & 0xff);
}

/** Records `from` to `from + n - 1`, each of `length` bytes. */
function batch(from: number, n: number, length: number): Uint8Array[] {
  return Array.from({ length: n }, (_, i) => record(from + i, length));
}

/**
 * A list on a new app, and a janitor app of the same creator. The family
 * box access of the list app is as `access` says.
 */
async function setup(
  args: { size_hint: bigint; id_width: bigint },
  access = true,
) {
  const list = await openList("bears", args);
  const { algod, client, creator, appId, appAddress } = list;
  const { appClient: janitor } = await OrderedListJanitorClient.create.bare({
    algod,
    sender: creator,
    note: encoder.encode(`janitor:${Date.now()}:${Math.random()}`),
  });
  if (access) {
    await client.call.set_family_access({
      args: { on: true },
      sender: creator,
    });
  }
  const minBalance = async () =>
    (await algod.accountInformation(appAddress).do()).minBalance;
  /** One call of `compact_order`; the list is compared with the model after. */
  const compact = async (from: bigint, maxPages: bigint) => {
    const { returnValue } = await janitor.call.compact_order({
      args: { app: appId, name: "bears", from_page: from, max_pages: maxPages },
      sender: creator,
    });
    await list.check();
    return returnValue;
  };
  const trim = async (maxBoxes: bigint) => {
    const { returnValue } = await janitor.call.trim_slots({
      args: { app: appId, name: "bears", max_boxes: maxBoxes },
      sender: creator,
    });
    await list.check();
    return Number(returnValue);
  };
  const unspill = async (id: number) => {
    const { returnValue } = await janitor.call.unspill({
      args: { app: appId, name: "bears", id: BigInt(id) },
      sender: creator,
    });
    await list.check();
    return returnValue;
  };
  return { ...list, janitor, minBalance, compact, trim, unspill };
}

/** A list of 1,000 records whose five order pages would fit in three. */
async function fragmented(access = true) {
  const list = await setup({ size_hint: 2n, id_width: 4n }, access);
  const { insert, remove, check } = list;
  for (let at = 0; at < 1600; at += 200) {
    await insert(at, batch(at, 200, 2));
  }
  // A split puts a new page in the middle of the directory.
  await insert(100, batch(1600, 200, 2));
  // Removes leave pages far under the fill target that do not merge.
  await remove(0, 150);
  await remove(434, 250);
  await remove(568, 200);
  await remove(752, 200);
  const { header } = await check();
  expect(header.pages).toEqual([
    { pageId: 0, count: 142 },
    { pageId: 5, count: 292 },
    { pageId: 1, count: 134 },
    { pageId: 2, count: 184 },
    { pageId: 3, count: 248 },
  ]);
  expect(header.nextPageId).toBe(6);
  return list;
}

describe("OrderedListJanitor on LocalNet", () => {
  test(
    "compact_order packs the order in steps, and the list is valid after each",
    TIMEOUT,
    async () => {
      const { compact, check, minBalance, insert, remove, state } =
        await fragmented();
      const before = await check();

      // Two pages in a call. After each, `compact` compares the list with
      // the model: the order and the records are as they were.
      let from = await compact(0n, 2n);
      expect(from).toBe(2n);
      // The owner writes between two steps of the job.
      await insert(50, batch(3000, 60, 2));
      await remove(700, 30);
      const balance = await minBalance();
      let steps = 1;
      while (from > 0n) {
        from = await compact(from, 2n);
        steps += 1;
      }
      expect(steps).toBeGreaterThan(2);

      const after = await state();
      expect(after.order.length).toBe(1030);
      // Every page but the last is at the fill target or above it, and the
      // ids of the pages are their places in the directory. Page 0 is above
      // the target since the insert of the owner, and is left as it is.
      expect(after.header.pages).toEqual([
        { pageId: 0, count: 444 },
        { pageId: 1, count: 384 },
        { pageId: 2, count: 202 },
      ]);
      expect(after.header.nextPageId).toBe(3);
      expect(after.header.pageCount).toBeLessThan(before.header.pageCount);
      // Two order pages are gone, and their deposit is free: 2,500 for a
      // box, and 400 for each byte of its name, `q_bears.order[n]`, and of
      // its entry in the directory. The ids are in the pages that stay.
      expect(await minBalance()).toBe(balance - 2n * (2_500n + 20n * 400n));
      // The records did not move: the slot boxes are those of before, but
      // for what the owner wrote.
      expect(after.spilled).toEqual(before.spilled);

      // A packed order stays as it is, and the list takes writes again.
      expect(await compact(0n, 8n)).toBe(0n);
      expect((await state()).header.pages).toEqual(after.header.pages);
      await insert(1030, batch(4000, 200, 2));
      expect((await check()).header.pages).toEqual([
        { pageId: 0, count: 444 },
        { pageId: 1, count: 384 },
        { pageId: 2, count: 384 },
        { pageId: 3, count: 18 },
      ]);
    },
  );

  test(
    "trim_slots lowers the first fresh id past the slot boxes that are gone",
    TIMEOUT,
    async () => {
      // Three ids to a slot box.
      const { insert, remove, check, trim } = await setup({
        size_hint: 500n,
        id_width: 2n,
      });
      for (let at = 0; at < 15; at += 5) {
        await insert(at, batch(at, 5, 500));
      }
      expect((await check()).order).toEqual(
        Array.from({ length: 15 }, (_, id) => id),
      );
      // The slot boxes 1 to 3 go while slot box 4 has live ids, and then
      // slot box 4 goes.
      await remove(3, 9);
      await remove(3, 3);
      const before = await check();
      expect(before.boxes).toEqual([
        "q_bears.meta",
        "q_bears.order[0]",
        "q_bears.slots[0]",
      ]);
      expect(before.header.slotHigh).toBe(12);

      // Two missing slot boxes in a call.
      expect(await trim(2n)).toBe(6);
      expect(await trim(2n)).toBe(3);
      expect(await trim(2n)).toBe(3);
      expect((await check()).header.slotHigh).toBe(3);
      // Fresh ids fill the real end of the slot store again.
      expect(await insert(3, batch(20, 2, 500))).toEqual([3, 4]);
    },
  );

  test(
    "unspill brings a record home when its slot box has room",
    TIMEOUT,
    async () => {
      const { client, creator, janitor, appId, insert, set, check, unspill } =
        await setup({ size_hint: 100n, id_width: 2n });
      const ids = await insert(0, batch(0, 10, 100));
      await set(ids[5], record(50, 1100));
      // The slot box has no room for 200 bytes more: the record spills.
      await set(ids[6], record(51, 300));
      // A record that fits in no slot box.
      await set(ids[7], record(52, 3000));
      expect([...(await check()).spilled]).toEqual([ids[6], ids[7]]);

      // No room under the fill target yet.
      expect(await unspill(ids[6])).toBe(false);
      await set(ids[5], record(53, 100));
      expect(await unspill(ids[6])).toBe(true);
      // `unspill` has compared the list with the model: the record has its
      // id and its bytes, and so have the records after it.
      const home = await check();
      expect([...home.spilled]).toEqual([ids[7]]);
      expect(home.boxes).not.toContain(`q_bears.spill[${ids[6]}]`);
      expect(home.slotBoxes.get(0)).toEqual({
        slots: 10,
        size: 2 + 20 + 8 * 100 + 300,
      });

      // Not spilled, too large for a slot box, and not live.
      expect(await unspill(ids[6])).toBe(false);
      expect(await unspill(ids[7])).toBe(false);
      await expect(
        janitor.call.unspill({
          args: { app: appId, name: "bears", id: 10n },
          sender: creator,
        }),
      ).rejects.toThrow("ERR:DEAD");

      // The record takes writes as before.
      await set(ids[6], record(54, 40));
      expect(
        (
          await client.call.get({
            args: { name: "bears", id: BigInt(ids[6]) },
            sender: creator,
          })
        ).returnValue,
      ).toEqual(record(54, 40));
    },
  );

  test(
    "the janitor does nothing while the family box access is off, or for another creator",
    TIMEOUT,
    async () => {
      const list = await fragmented(false);
      const { localnet, algod, client, creator, janitor, appId, check } = list;
      const before = await check();
      const compact = (by: OrderedListJanitorClient, sender: typeof creator) =>
        by.call.compact_order({
          args: { app: appId, name: "bears", from_page: 0n, max_pages: 2n },
          sender,
        });

      // The access is off: the janitor cannot as much as read a box.
      await expect(compact(janitor, creator)).rejects.toThrow(
        "may not read box",
      );
      expect((await check()).header).toEqual(before.header);

      // Only the creator switches the access, and only the creator calls
      // the janitor.
      const other = await localnet.generateAccount({ fund: 20_000_000n });
      await expect(
        client.call.set_family_access({ args: { on: true }, sender: other }),
      ).rejects.toThrow("ERR:AUTH");
      await client.call.set_family_access({
        args: { on: true },
        sender: creator,
      });
      await expect(compact(janitor, other)).rejects.toThrow("ERR:AUTH");
      await expect(
        janitor.call.trim_slots({
          args: { app: appId, name: "bears", max_boxes: 1n },
          sender: other,
        }),
      ).rejects.toThrow("ERR:AUTH");
      await expect(
        janitor.call.unspill({
          args: { app: appId, name: "bears", id: 0n },
          sender: other,
        }),
      ).rejects.toThrow("ERR:AUTH");

      // A janitor of another creator, with the access on.
      const { appClient: foreign } = await OrderedListJanitorClient.create.bare(
        {
          algod,
          sender: other,
          note: encoder.encode(`janitor:${Date.now()}:${Math.random()}`),
        },
      );
      await expect(compact(foreign, other)).rejects.toThrow(
        /foreign app \d+ may not read box/,
      );
      expect((await check()).header).toEqual(before.header);

      // The janitor of the creator works now, and stops when the access is
      // off again.
      expect((await compact(janitor, creator)).returnValue).toBeGreaterThan(0n);
      const packed = await check();
      expect(packed.header).not.toEqual(before.header);
      await client.call.set_family_access({
        args: { on: false },
        sender: creator,
      });
      await expect(compact(janitor, creator)).rejects.toThrow(
        "may not read box",
      );
      expect((await check()).header).toEqual(packed.header);
    },
  );

  test(
    "one group switches the access on, runs the janitor and switches it off",
    TIMEOUT,
    async () => {
      const { algod, client, creator, janitor, appId, check, minBalance } =
        await fragmented(false);
      const before = await check();
      const balance = await minBalance();
      const sender = creator;
      // The note tells two calls with the same arguments apart.
      const compact = (from: bigint, note = "") =>
        janitor.params.compact_order({
          args: { app: appId, name: "bears", from_page: from, max_pages: 2n },
          sender,
          note: encoder.encode(note),
        });

      const composer = new TransactionComposer({
        getSuggestedParams: () => algod.getTransactionParams().do(),
      })
        .addMethodCall(
          client.params.set_family_access({ args: { on: true }, sender }),
        )
        // Five pages, two in a call. The indexes to go on from are known
        // from the list: the second call empties two pages into the page
        // at index 1 and stays at index 2.
        .addMethodCall(compact(0n))
        .addMethodCall(compact(2n))
        .addMethodCall(compact(2n, "again"))
        .addMethodCall(
          janitor.params.trim_slots({
            args: { app: appId, name: "bears", max_boxes: 4n },
            sender,
          }),
        )
        .addMethodCall(
          client.params.set_family_access({ args: { on: false }, sender }),
        );
      const { methodResults } = await composer.execute(algod);
      expect(methodResults.map((result) => result.returnValue)).toEqual([
        undefined,
        2n,
        2n,
        0n,
        BigInt(before.header.slotHigh),
        undefined,
      ]);

      const after = await check();
      expect(after.header.pages).toEqual([
        { pageId: 0, count: 384 },
        { pageId: 1, count: 384 },
        { pageId: 2, count: 232 },
      ]);
      expect(after.header.nextPageId).toBe(3);
      expect(await minBalance()).toBe(balance - 2n * (2_500n + 20n * 400n));

      // The access is off again: the janitor is shut out.
      await expect(
        janitor.call.compact_order({
          args: { app: appId, name: "bears", from_page: 0n, max_pages: 1n },
          sender,
        }),
      ).rejects.toThrow("may not read box");
    },
  );

  test(
    "compact_order and trim_slots maintain fixed-size slots; unspill is refused",
    TIMEOUT,
    async () => {
      const list = await openFixedList("fixed", {
        record_size: 8n,
        id_width: 4n,
      });
      const { algod, client, creator, appId, insert, remove, check } = list;
      const { appClient: janitor } = await OrderedListJanitorClient.create.bare(
        {
          algod,
          sender: creator,
          note: encoder.encode(`fixed-janitor:${Date.now()}:${Math.random()}`),
        },
      );
      await client.call.set_family_access({
        args: { on: true },
        sender: creator,
      });

      let count = 0;
      for (const n of [200, 200, 200]) {
        await insert(count, batch(count, n, 8));
        count += n;
      }
      await remove(50, 100);
      let state = await check();
      expect(state.header.layout).toBe(2);
      expect(state.header.pageCount).toBe(2);

      let from = 0n;
      for (let step = 0; step < 4; step++) {
        const { returnValue } = await janitor.call.compact_order({
          args: {
            app: appId,
            name: "fixed",
            from_page: from,
            max_pages: 1n,
          },
          sender: creator,
        });
        state = await check();
        if (returnValue === 0n) break;
        from = returnValue;
      }
      expect(state.order).toHaveLength(500);

      await remove(state.order.length - 100, 100);
      state = await check();
      const slotHigh = state.header.slotHigh;
      const { returnValue: trimmed } = await janitor.call.trim_slots({
        args: { app: appId, name: "fixed", max_boxes: 4n },
        sender: creator,
      });
      expect(trimmed).toBe(BigInt(slotHigh));
      expect((await check()).header.slotHigh).toBe(slotHigh);
      await expect(
        janitor.call.unspill({
          args: { app: appId, name: "fixed", id: 0n },
          sender: creator,
        }),
      ).rejects.toThrow("ERR:LAYOUT");

      await client.call.set_family_access({
        args: { on: false },
        sender: creator,
      });
    },
  );
});
