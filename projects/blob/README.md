# blob

BlobStorage stores one byte string larger than a box in the boxes of an Algorand app. The blob is cut into chunks of one size, so the chunk of a byte follows from its offset by arithmetic.

It is one of the three storage tiers of this repository:

| Tier        | Project                                  | Use it for                                                     |
| ----------- | ---------------------------------------- | -------------------------------------------------------------- |
| PackedList  | [`projects/packedlist`](../packedlist)   | fixed-size records, append-mostly, with no per-record overhead |
| OrderedList | [`projects/orderedlist`](../orderedlist) | records that are inserted, moved, resized and removed          |
| BlobStorage | this project                             | one byte string larger than a box                              |

Use it for a single large value: a file, an image, a program. One name holds one blob; a host that has many blobs gives each a name.

## Use

A contract imports the functions it needs. They act on the boxes of the calling app.

```ts
import { create, append, read } from "blob";

create("logo", 2048);
append("logo", part);
const head = read("logo", 0, 64);
```

The `Blob` contract in `src/blob.algo.ts` holds the same functions as ABI methods. Its typed client is generated from the ARC-56 file:

```ts
import { BlobClient } from "blob/client";
import { readBlob } from "blob/layout";

const { appClient: client } = await BlobClient.create.bare({ algod, sender });
await client.call.create({ args: { name: "logo", chunk_size: 2048n }, sender });
await client.call.append({ args: { name: "logo", data }, sender });
const { data: bytes } = (await readBlob(algod, client.appId, "logo"))!;
```

| Import        | What it is                                     |
| ------------- | ---------------------------------------------- |
| `blob`        | the library functions, for a contract          |
| `blob/client` | the typed client of the `Blob` contract        |
| `blob/layout` | off chain: box names, `readBlob` and `boxesOf` |

## Functions

Every function takes the name of the blob first.

| Function                           | What it does                                                       |
| ---------------------------------- | ------------------------------------------------------------------ |
| `create(name, chunkSize)`          | creates an empty blob in chunks of `chunkSize` bytes, 1 to 32,768  |
| `exists(name)`                     | whether the blob exists                                            |
| `length(name)`, `chunkSize(name)`  | the bytes of the blob; the bytes of a full chunk                   |
| `append(name, data)`               | appends bytes at the end; returns the new length                   |
| `write(name, offset, data)`        | overwrites bytes within the length of the blob                     |
| `read(name, offset, length)`       | the bytes of a range, at most 4,096                                |
| `truncate(name, length, maxBoxes)` | shortens the blob in steps; returns the length that it has reached |
| `drop(name, maxBoxes)`             | deletes the blob in steps; returns 0 when it is gone               |

- `append`, `write` and `read` may cross chunk boundaries.
- `truncate` takes `maxBoxes` chunks at most from the end in a call and writes the length that it has reached, so the blob is valid after each call. Call it again until it returns the length that was asked for.
- The functions do not buy opcode budget. The `Blob` contract shows what each needs.
- The contract adds `append_many(name, part1, part2, part3, part4)`, which appends four parts in one call.

## Errors

| Error        | Meaning                                                                           |
| ------------ | --------------------------------------------------------------------------------- |
| `ERR:EXISTS` | the blob exists already, or is still being dropped                                |
| `ERR:NEXIST` | no such blob                                                                      |
| `ERR:CHUNK`  | `create` with a chunk size of 0 or over 32,768                                    |
| `ERR:OOB`    | a read or a write past the end of the blob, or a truncate to more than its length |

## Boxes

Every box of the blob `name` starts with `b_<name>`, in ARC-87 notation: `.` for a nested key and `[n]` for a box number.

| Box             | Content                                                                      |
| --------------- | ---------------------------------------------------------------------------- |
| `b_<name>.meta` | the header: `version` (1 byte, 1), `chunkSize` (4 bytes), `length` (8 bytes) |
| `b_<name>[<n>]` | chunk `n`: the bytes `n * chunkSize` on                                      |

- **A prefix for each tier.** `p_` is PackedList, `q_` is OrderedList and `b_` is BlobStorage, so a reader knows the layout from the name of a box.
- **A caller escapes its own name.** A name that contains `.`, `[`, `]`, `$` or `{` is escaped as ARC-87 requires before the call.
- **A range names its chunks.** Every chunk but the last is full, so the chunk of a byte is `offset / chunkSize`. `boxesOf` in `blob/layout` gives the boxes of a range.

## Choosing the chunk size

Box I/O is paid for by the size of every box that a group touches, not by the bytes that it reads: one box reference buys 2,048 bytes.

| Chunk size          | Good for                                 | Because                                                                                                                 |
| ------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 2,048 bytes or less | a blob that contracts read               | a chunk takes one box reference, so a read of a range takes one transaction                                             |
| 32,768 bytes        | a blob that is stored and read off chain | 16 times fewer boxes; a chunk takes 16 box references, so a call that touches two chunks rides with four more app calls |

## Limits

- The length is a 64-bit number, and the chunk number is limited only by the 64 bytes of a box name.
- `read` returns one AVM value: at most 4,096 bytes.
- The contract compiles to AVM 11.

Two limits are those of an app call, not of the library:

- An ABI argument is at most 4,096 bytes with its two length bytes, and the arguments of a call 16,384 bytes together. `append_many` of the `Blob` contract carries four parts of 4,000 bytes in a call.
- A return value is a log, and the logs of one call hold 1,024 bytes, so `read` of the contract returns at most 1,018 bytes. Read more from the boxes with `readBlob`.

## Costs

An upload of 1 MiB in calls of `append_many` with 16,000 bytes each, and a read of 1,000 bytes across a chunk boundary. Measured on LocalNet (node 5.1.1, consensus v43) through the `Blob` contract; `npx vitest run test/bench.localnet.test.ts` repeats the measurement.

|                        | Chunks of 2,048 bytes | Chunks of 32,768 bytes |
| ---------------------- | --------------------- | ---------------------- |
| Chunks                 | 512                   | 32                     |
| Calls of the upload    | 66                    | 66                     |
| Transactions in a call | 2                     | 5                      |
| Opcodes of a call      | 2,059                 | 1,159                  |
| Fees of the upload     | 0.356 Algo            | 0.422 Algo             |
| Deposit                | 422.92 Algo           | 419.63 Algo            |
| Of which the bytes     | 419.43 Algo           | 419.43 Algo            |
| Read: opcodes          | 303                   | 303                    |
| Read: box references   | 3                     | 33                     |
| Read: transactions     | 1                     | 5                      |
| Read: fee              | 1,000 microAlgo       | 5,000 microAlgo        |

- The deposit is that of the bytes, 400 microAlgo each, and of the boxes: 3.49 Algo for 512 chunks, 0.20 Algo for 32.
- With chunks of 32,768 bytes the upload pays more fees, because each call needs four more transactions for its box references.
- The fees are what the sender paid for the upload: the transactions, the top-ups of the opcode budget, and the surcharge on the argument bytes past the first 2,048 of a call.

## Develop

```sh
npm install
npm run build       # compile the contract, generate and compile the client
npm run typecheck
npm run lint
npm test            # needs a LocalNet: algod on 4001, KMD on 4002
```

The tests are LocalNet tests in `test/*.localnet.test.ts`. After each call they read every chunk of the blob and compare the bytes with a local copy, with chunks of 100 bytes and of 32,768. `test/bench.localnet.test.ts` prints the cost table.

Design notes are in [`docs/storage-tiers-research.md`](../../docs/storage-tiers-research.md).
