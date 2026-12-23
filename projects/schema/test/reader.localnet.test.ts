/**
 * The BearReader contract on a LocalNet (algod 4001, KMD 4002):
 *
 *   npx vitest run test/reader.localnet.test.ts
 *
 * A reader in one app reads a field of a SchemaHost in another. Every call
 * of the reader is a transaction with the references that the test lists
 * and no others, so that a test shows what a caller has to list.
 */
import { describe, expect, test } from "vitest";
import {
  concat,
  decodeBear,
  encodeBear,
  exact,
  fieldBox,
  note,
  openHost,
  readBox,
  references,
  writeField,
} from "./harness.js";
import { deployReader } from "./localnet.js";
import type { Sender } from "./localnet.js";

const TIMEOUT = { timeout: 300_000 };
const NONE = new Uint8Array();
const hashOf = (byte: number) => new Uint8Array(32).fill(byte);
const HASH = hashOf(1);
const BEAR = encodeBear(5n, "Grizzly");

/**
 * A host with the field `bear` and the layout hash `HASH`, and a reader
 * that an account other than the creator of the host deployed. Foreign
 * reads are as a new app has them: off.
 */
async function open() {
  const host = await openHost();
  const { localnet, algod, client, appId, creator, other } = host;
  await writeField(client, creator, "bear", BEAR);
  await client.call.set_schema_hash({
    args: { hash: HASH },
    sender: creator,
    note: note(),
  });
  const { reader, readerId } = await deployReader(localnet, other);

  const foreignReads = (enabled: boolean) =>
    client.call.set_foreign_reads({
      args: { enabled },
      sender: creator,
      note: note(),
    });
  /** The references of a read of the field `path` of `size` bytes. */
  const listed = (path: string, size = 0) => ({
    appForeignApps: [appId],
    boxes: references(appId, fieldBox(path), size),
  });
  /** `count` of the reader as a transaction of `sender`. */
  const count = async (
    expectedHash: Uint8Array,
    path = "bear",
    resources: object = listed(path),
    from: { reader: typeof reader; sender: Sender } = { reader, sender: other },
  ) => {
    const { methodResults } = await exact(algod)
      .addMethodCall(
        from.reader.params.count({
          args: { storeApp: appId, expectedHash, path },
          sender: from.sender,
          note: note(),
          ...resources,
        }),
      )
      .execute(algod);
    return methodResults[0].returnValue;
  };
  /** `range` of the reader as a transaction. */
  const range = async (
    expectedHash: Uint8Array,
    path: string,
    start: number,
    length: number,
    resources: object,
  ) => {
    const { methodResults } = await exact(algod)
      .addMethodCall(
        reader.params.range({
          args: {
            storeApp: appId,
            expectedHash,
            path,
            start: BigInt(start),
            length: BigInt(length),
          },
          sender: other,
          note: note(),
          ...resources,
        }),
      )
      .execute(algod);
    return methodResults[0].returnValue;
  };
  return { ...host, reader, readerId, foreignReads, listed, count, range };
}

describe("BearReader on LocalNet", () => {
  test(
    "the reader decodes the field when the hash matches, and only then",
    TIMEOUT,
    async () => {
      const { client, creator, foreignReads, listed, count } = await open();
      await foreignReads(true);

      expect(await count(HASH)).toBe(5n);

      // Another hash than the one of the host.
      await expect(count(hashOf(2))).rejects.toThrow("schema hash mismatch");

      // The host moves to another layout: the reader that is pinned to the
      // old hash fails, and one that has the new hash reads.
      await client.call.set_schema_hash({
        args: { hash: hashOf(2) },
        sender: creator,
        note: note(),
      });
      await expect(count(HASH)).rejects.toThrow("schema hash mismatch");
      expect(await count(hashOf(2))).toBe(5n);

      // A host without a hash matches none.
      await client.call.set_schema_hash({
        args: { hash: NONE },
        sender: creator,
        note: note(),
      });
      await expect(count(HASH)).rejects.toThrow("schema hash mismatch");
      await expect(count(hashOf(0))).rejects.toThrow("schema hash mismatch");
      await client.call.set_schema_hash({
        args: { hash: HASH },
        sender: creator,
        note: note(),
      });
      expect(await count(HASH)).toBe(5n);

      // The hash matches, and the box is not there or is not a Bear.
      await expect(count(HASH, "cub")).rejects.toThrow(
        "bear box does not exist",
      );
      await writeField(client, creator, "cub", new Uint8Array([1, 2, 3]));
      await expect(count(HASH, "cub")).rejects.toThrow(
        "invalid tuple encoding",
      );
      await writeField(
        client,
        creator,
        "cub",
        concat([encodeBear(2n, "Kodiak"), new Uint8Array(1)]),
      );
      await expect(count(HASH, "cub")).rejects.toThrow(
        "invalid number of bytes for Bear",
      );
      await writeField(client, creator, "cub", encodeBear(2n, "Kodiak"));
      expect(await count(HASH, "cub", listed("cub"))).toBe(2n);
    },
  );

  test("the reader fails while foreign reads are off", TIMEOUT, async () => {
    const { localnet, appId, creator, readerId, foreignReads, count } =
      await open();
    // A second reader, of the creator of the host.
    const own = { ...(await deployReader(localnet, creator)), sender: creator };
    // What the network says to a reader of another creator, and of the same.
    const foreign = `may not read box of ${appId}`;
    const family = /family app \d+ may not read box of/;

    // The hash matches all along. A new app has foreign reads off.
    await expect(count(HASH)).rejects.toThrow(`foreign app ${readerId}`);
    await expect(count(HASH)).rejects.toThrow(foreign);
    await expect(count(HASH, "bear", undefined, own)).rejects.toThrow(family);

    await foreignReads(true);
    expect(await count(HASH)).toBe(5n);
    expect(await count(HASH, "bear", undefined, own)).toBe(5n);

    await foreignReads(false);
    await expect(count(HASH)).rejects.toThrow(foreign);
    await expect(count(HASH, "bear", undefined, own)).rejects.toThrow(family);

    // The check of the hash comes first, and it needs no foreign reads:
    // a global of another app is read as ever.
    await expect(count(hashOf(2))).rejects.toThrow("schema hash mismatch");

    await foreignReads(true);
    expect(await count(HASH)).toBe(5n);
  });

  test(
    "the caller lists the app and the box of the field",
    TIMEOUT,
    async () => {
      const { appId, foreignReads, listed, count } = await open();
      await foreignReads(true);

      await expect(count(HASH, "bear", {})).rejects.toThrow("unavailable App");
      await expect(
        count(HASH, "bear", { appForeignApps: [appId] }),
      ).rejects.toThrow("invalid Box reference");
      expect(await count(HASH, "bear", listed("bear"))).toBe(5n);
    },
  );

  test(
    "a field longer than 4,096 bytes is read by ranges",
    TIMEOUT,
    async () => {
      const {
        algod,
        client,
        appId,
        creator,
        foreignReads,
        listed,
        count,
        range,
      } = await open();
      await foreignReads(true);
      const long = encodeBear(7n, "b".repeat(6000));
      expect(long).toHaveLength(6012);
      await writeField(client, creator, "long", long);
      expect(await readBox(algod, appId, fieldBox("long"))).toEqual(long);
      // 6,012 bytes are three references: the box and two empty ones.
      const three = listed("long", long.length);
      expect(three.boxes).toHaveLength(3);
      const two = { ...three, boxes: three.boxes.slice(0, 2) };

      // `count` takes the whole box onto the stack, which ends at 4,096 bytes.
      await expect(count(HASH, "long", three)).rejects.toThrow(
        "app_box_get produced a too big (6012) byte-array",
      );

      // A range of any length needs the references for the whole box.
      await expect(range(HASH, "long", 0, 8, two)).rejects.toThrow(
        "read budget exceeded",
      );

      // The count of the bear is the first eight bytes of its box.
      const head = (await range(HASH, "long", 0, 8, three)) as Uint8Array;
      expect(new DataView(head.buffer, head.byteOffset).getBigUint64(0)).toBe(
        7n,
      );

      // The whole box, a range of 1,000 bytes at a time.
      const parts: Uint8Array[] = [];
      for (let start = 0; start < long.length; start += 1000) {
        const length = Math.min(1000, long.length - start);
        const part = (await range(
          HASH,
          "long",
          start,
          length,
          three,
        )) as Uint8Array;
        expect(part).toHaveLength(length);
        parts.push(part);
      }
      expect(parts).toHaveLength(7);
      expect(concat(parts)).toEqual(long);
      expect(decodeBear(concat(parts))).toEqual({
        count: 7n,
        species: "b".repeat(6000),
      });

      // A call returns what it logs, and the logs of a call end at 1,024
      // bytes: 1,018 of a range, its length and the prefix of a return value.
      expect(await range(HASH, "long", 4096, 1018, three)).toEqual(
        long.slice(4096, 4096 + 1018),
      );
      await expect(range(HASH, "long", 4096, 1019, three)).rejects.toThrow(
        "program logs too large",
      );

      // The hash is checked as in `count`, and a range ends where the box ends.
      await expect(range(hashOf(2), "long", 0, 8, three)).rejects.toThrow(
        "schema hash mismatch",
      );
      await expect(range(HASH, "long", 6000, 13, three)).rejects.toThrow(
        "extraction end 6013 is beyond length: 6012",
      );
      expect(await range(HASH, "long", 6000, 12, three)).toEqual(
        long.slice(6000),
      );
    },
  );
});
