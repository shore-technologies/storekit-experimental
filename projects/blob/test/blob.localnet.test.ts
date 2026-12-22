/**
 * The Blob contract on a LocalNet (algod 4001, KMD 4002):
 *
 *   npx vitest run test/blob.localnet.test.ts
 */
import { describe, expect, test } from "vitest";
import { boxesOf, boxNames, readBlob } from "../clients/layout.js";
import { bytes, openBlob } from "./harness.js";
import type { Riders } from "./harness.js";

const TIMEOUT = { timeout: 900_000 };

/**
 * The same tests with small chunks and with the largest. `part` is the size
 * of the four parts of an `append_many`, and `step` the chunks of one call
 * of `truncate` or `drop`.
 */
const SIZES: Array<{
  chunkSize: number;
  riders: Riders;
  part: number;
  step: number;
}> = [
  // 4,000 bytes span 40 chunks: six calls of `noop` carry their references.
  { chunkSize: 100, riders: { free: 6, io: 0 }, part: 300, step: 10 },
  // Two chunks of 32,768 bytes need 32 references' worth of I/O budget.
  { chunkSize: 32768, riders: { free: 0, io: 5 }, part: 4000, step: 1 },
];

describe.each(SIZES)(
  "Blob on LocalNet, chunks of $chunkSize bytes",
  ({ chunkSize, riders, part, step }) => {
    /** A blob of several chunks: two and a bit of them, or sixty. */
    const filled = async () => {
      const blob = await openBlob("logo", chunkSize, riders);
      for (let n = 0; n < 5; n++) {
        await blob.appendMany([0, 1, 2, 3].map((i) => bytes(n * 4 + i, part)));
      }
      return blob;
    };

    test(
      "appends span chunks, and ranges read across their boundaries",
      TIMEOUT,
      async () => {
        const { client, creator, append, appendMany, read, copy, check } =
          await openBlob("logo", chunkSize, riders);
        const sender = creator;
        expect((await check()).boxes).toEqual(["b_logo.meta"]);

        await append(bytes(1, 10));
        await append(bytes(2, 4000));
        await append(new Uint8Array());
        for (let n = 0; n < 5; n++) {
          await appendMany(
            [0, 1, 2, 3].map((i) => bytes(10 + n * 4 + i, part)),
          );
        }
        // A part may be empty.
        await appendMany([
          bytes(40, 7),
          new Uint8Array(),
          bytes(41, 5),
          new Uint8Array(),
        ]);

        const total = 10 + 4000 + 20 * part + 12;
        const { header, chunks, boxes } = await check();
        expect(header).toEqual({ version: 1, chunkSize, length: total });
        // Every chunk but the last is full.
        const full = Math.floor(total / chunkSize);
        expect(chunks).toEqual([
          ...Array.from({ length: full }, () => chunkSize),
          ...(total % chunkSize > 0 ? [total % chunkSize] : []),
        ]);
        expect(chunks.length).toBeGreaterThan(2);
        expect(boxes.length).toBe(chunks.length + 1);
        expect(
          (await client.call.length({ args: { name: "logo" }, sender }))
            .returnValue,
        ).toBe(BigInt(total));

        const ranges: Array<[number, number]> = [
          [0, 10],
          // Across the first boundary, and across the last but one.
          [chunkSize - 5, 10],
          [(full - 1) * chunkSize - 30, 60],
          // As many bytes as a return value holds.
          [chunkSize - 2000 > 0 ? chunkSize - 2000 : 150, 4000],
          [total - 12, 12],
          [total, 0],
        ];
        for (const [offset, length] of ranges) {
          expect(await read(offset, length)).toEqual(
            copy().slice(offset, offset + length),
          );
        }
      },
    );

    test(
      "a write overwrites a range that crosses a chunk boundary",
      TIMEOUT,
      async () => {
        const { write, read, copy, check } = await filled();
        const before = await check();

        // `write` has compared every chunk with the copy after each call.
        await write(chunkSize - 150 > 0 ? chunkSize - 150 : 50, bytes(90, 300));
        await write(0, bytes(91, 1));
        await write(copy().length - 3, bytes(92, 3));
        await write(10, new Uint8Array());
        const after = await check();
        expect(after.chunks).toEqual(before.chunks);
        expect(await read(chunkSize - 10, 20)).toEqual(
          copy().slice(chunkSize - 10, chunkSize + 10),
        );
      },
    );

    test(
      "truncate shortens to the middle of a chunk and to nothing, in steps",
      TIMEOUT,
      async () => {
        const { truncate, append, check } = await filled();
        const total = 20 * part;
        const half = Math.floor(total / 2) + 7;

        // A call takes `step` chunks at most, and says where it is.
        const reached: number[] = [];
        while (reached.at(-1) !== half)
          reached.push(await truncate(half, step));
        expect(reached.length).toBeGreaterThan(1);
        expect(reached).toEqual([...reached].sort((a, b) => b - a));
        const { chunks } = await check();
        expect(chunks.at(-1)).toBe(half % chunkSize);

        // The length that it has already is no work.
        expect(await truncate(half, step)).toBe(half);

        let length = half;
        let calls = 0;
        for (; length > 0; calls++) length = await truncate(0, step);
        expect(calls).toBe(Math.ceil(chunks.length / step));
        expect((await check()).boxes).toEqual(["b_logo.meta"]);

        // An empty blob takes appends.
        await append(bytes(5, 250));
      },
    );

    test(
      "drop deletes a blob in steps and leaves no box",
      TIMEOUT,
      async () => {
        const { algod, appId, client, creator, call, check } = await filled();
        const sender = creator;
        const { boxes } = await check();
        // Another blob of the app, which the drop must leave alone.
        await client.call.create({
          args: { name: "log", chunk_size: 64n },
          sender,
        });

        const drop = () =>
          call(
            client.params.drop({
              args: { name: "logo", max_boxes: BigInt(step) },
              sender,
            }),
          );
        const left = () => boxNames(algod, appId, "b_logo.", "b_logo[");

        expect(await drop()).toBeGreaterThan(0n);
        expect((await left()).length).toBe(boxes.length - step);
        // A blob that is being dropped is no blob any more, and its name is
        // not free yet.
        await expect(
          client.call.length({ args: { name: "logo" }, sender }),
        ).rejects.toThrow("ERR:NEXIST");
        await expect(
          client.call.append({
            args: { name: "logo", data: bytes(0, 4) },
            sender,
          }),
        ).rejects.toThrow("ERR:NEXIST");
        await expect(
          client.call.create({
            args: { name: "logo", chunk_size: BigInt(chunkSize) },
            sender,
          }),
        ).rejects.toThrow("ERR:EXISTS");

        let calls = 1;
        for (let rest = 1n; rest > 0n; calls++) rest = await drop();
        expect(calls).toBe(Math.ceil(boxes.length / step));
        expect(await boxNames(algod, appId)).toEqual(["b_log.meta"]);

        // The name is free again.
        await client.call.create({
          args: { name: "logo", chunk_size: 8n },
          sender,
        });
        expect((await readBlob(algod, appId, "logo"))!.header.chunkSize).toBe(
          8,
        );
      },
    );
  },
);

describe("Blob on LocalNet", () => {
  test("two blobs of one app share no box", TIMEOUT, async () => {
    const { algod, appId, client, creator, append, check } = await openBlob(
      "logo",
      100,
      { free: 0, io: 0 },
    );
    const sender = creator;
    await client.call.create({ args: { name: "log", chunk_size: 8n }, sender });
    await append(bytes(1, 250));
    await client.call.append({
      args: { name: "log", data: bytes(2, 20) },
      sender,
    });

    expect((await check()).boxes).toEqual([
      "b_logo.meta",
      "b_logo[0]",
      "b_logo[1]",
      "b_logo[2]",
    ]);
    const other = await readBlob(algod, appId, "log");
    expect(other!.data).toEqual(bytes(2, 20));
    expect(other!.boxes).toEqual([
      "b_log.meta",
      "b_log[0]",
      "b_log[1]",
      "b_log[2]",
    ]);
    expect(await readBlob(algod, appId, "lo")).toBeUndefined();
    // The chunks of a range follow from the chunk size.
    expect(boxesOf("logo", { chunkSize: 100 }, 95, 110)).toEqual([
      "b_logo.meta",
      "b_logo[0]",
      "b_logo[1]",
      "b_logo[2]",
    ]);
  });

  test("calls that cannot be done fail with their error", TIMEOUT, async () => {
    const { client, creator, append } = await openBlob("logo", 100, {
      free: 0,
      io: 0,
    });
    const sender = creator;
    const create = (name: string, chunk_size: bigint) =>
      client.call.create({ args: { name, chunk_size }, sender });

    await expect(create("logo", 100n)).rejects.toThrow("ERR:EXISTS");
    await expect(create("icon", 0n)).rejects.toThrow("ERR:CHUNK");
    await expect(create("icon", 32769n)).rejects.toThrow("ERR:CHUNK");

    const missing = { args: { name: "icon" }, sender };
    await expect(client.call.length(missing)).rejects.toThrow("ERR:NEXIST");
    await expect(
      client.call.append({ args: { name: "icon", data: bytes(0, 4) }, sender }),
    ).rejects.toThrow("ERR:NEXIST");
    await expect(
      client.call.read({
        args: { name: "icon", offset: 0n, length: 0n },
        sender,
      }),
    ).rejects.toThrow("ERR:NEXIST");
    await expect(
      client.call.truncate({
        args: { name: "icon", length: 0n, max_boxes: 1n },
        sender,
      }),
    ).rejects.toThrow("ERR:NEXIST");
    await expect(
      client.call.drop({ args: { name: "icon", max_boxes: 1n }, sender }),
    ).rejects.toThrow("ERR:NEXIST");

    await append(bytes(1, 250));
    // Bytes past the end of the blob.
    await expect(
      client.call.read({
        args: { name: "logo", offset: 241n, length: 10n },
        sender,
      }),
    ).rejects.toThrow("ERR:OOB");
    await expect(
      client.call.read({
        args: { name: "logo", offset: 251n, length: 0n },
        sender,
      }),
    ).rejects.toThrow("ERR:OOB");
    await expect(
      client.call.write({
        args: { name: "logo", offset: 248n, data: bytes(2, 3) },
        sender,
      }),
    ).rejects.toThrow("ERR:OOB");
    await expect(
      client.call.truncate({
        args: { name: "logo", length: 251n, max_boxes: 1n },
        sender,
      }),
    ).rejects.toThrow("ERR:OOB");
    // The contract returns what a log holds.
    expect(
      (
        await client.call.read({
          args: { name: "logo", offset: 90n, length: 20n },
          sender,
        })
      ).returnValue,
    ).toEqual(bytes(1, 250).slice(90, 110));
  });
});
