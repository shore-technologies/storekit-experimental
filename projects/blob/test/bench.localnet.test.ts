/**
 * What a blob of 1 MiB costs, on a LocalNet (algod 4001, KMD 4002):
 *
 *   npx vitest run test/bench.localnet.test.ts
 *
 * The figures are printed; the README and the research note quote them.
 */
import { describe, expect, test } from "vitest";
import { readBlob } from "../clients/layout.js";
import { bytes, group } from "./harness.js";
import type { Riders } from "./harness.js";
import { createLocalnet, deploy } from "./localnet.js";
import { measure } from "./measure.js";

const TIMEOUT = { timeout: 3_600_000 };
const MIB = 1_048_576;
/** The bytes of one part of an `append_many`: four parts in a call. */
const PART = 4000;

describe("the cost of BlobStorage", () => {
  const rows: Record<string, Record<string, number>> = {};

  test.each<{ chunkSize: number; riders: Riders }>([
    // 16,000 bytes span 9 chunks: with the header, 10 box references.
    { chunkSize: 2048, riders: { free: 1, io: 0 } },
    // Two chunks of 32,768 bytes need 32 references' worth of I/O budget.
    { chunkSize: 32768, riders: { free: 0, io: 4 } },
  ])(
    "an upload of 1 MiB and a range read, chunks of $chunkSize bytes",
    TIMEOUT,
    async ({ chunkSize, riders }) => {
      const name = "blob";
      const localnet = createLocalnet();
      const { algod } = localnet;
      const { client, appId, appAddress, creator } = await deploy(
        localnet,
        450_000_000n,
      );
      const sender = creator;
      const balance = async (address: typeof appAddress) =>
        (await algod.accountInformation(address).do()).amount;
      const minBalance = async () =>
        Number((await algod.accountInformation(appAddress).do()).minBalance);
      await client.call.create({
        args: { name, chunk_size: BigInt(chunkSize) },
        sender,
      });
      const header = await minBalance();
      const noop = () => client.params.noop({ sender });

      const data = bytes(chunkSize, MIB);
      const before = await balance(creator.address);
      let calls = 0;
      let opcodes = 0;
      for (let at = 0; at < MIB; at += 4 * PART, calls++) {
        const part = (i: number) =>
          data.subarray(at + i * PART, Math.min(MIB, at + (i + 1) * PART));
        const params = client.params.append_many({
          args: {
            name,
            part1: part(0),
            part2: part(1),
            part3: part(2),
            part4: part(3),
          },
          sender,
        });
        // The opcodes of a call in the middle of the upload.
        if (calls === 30) opcodes = (await measure(algod, params)).opcodes;
        await group(algod, params, noop, riders).execute(algod);
      }
      const fees = Number(before - (await balance(creator.address)));

      const state = (await readBlob(algod, appId, name))!;
      expect(state.header.length).toBe(MIB);
      expect(Buffer.from(state.data).equals(Buffer.from(data))).toBe(true);

      // 1,000 bytes across the boundary of two chunks.
      const read = await measure(
        algod,
        client.params.read({
          args: { name, offset: BigInt(chunkSize - 500), length: 1000n },
          sender,
        }),
      );
      rows[`chunks of ${chunkSize} bytes`] = {
        chunks: state.chunks.length,
        calls,
        "transactions in a call": 1 + riders.free + riders.io,
        "opcodes of a call": opcodes,
        "fees of the upload": fees,
        deposit: (await minBalance()) - header,
        "of which the bytes": MIB * 400,
        "read: opcodes": read.opcodes,
        "read: references": read.references,
        "read: transactions": read.txns,
        "read: fee": read.fee,
      };
      console.table(rows);
    },
  );
});
