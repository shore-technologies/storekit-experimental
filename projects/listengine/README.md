# list-engine

The list engine stores lists and blobs in the boxes of an Algorand app. It is one library for the layouts that Superbox, PackedList, the fixed slots of OrderedList and BlobStorage each have a library for: a list is a paged sequence, a slot store, or both, and a layout is a choice of two numbers.

It is the engine of StoreKit's Crate contract. `src/index.algo.ts` is `packages/contracts/src/list/engine.algo.ts` of StoreKit, copied as it is there; only the comment at its head differs.

| Project                                  | Use it for                                                      |
| ---------------------------------------- | --------------------------------------------------------------- |
| this project                             | the four fixed-size layouts on one box format, behind six calls |
| [`projects/packedlist`](../packedlist)   | fixed-size records, append-mostly, read on chain by index       |
| [`projects/orderedlist`](../orderedlist) | records that are read on chain by position, or that change size |
| [`projects/blob`](../blob)               | one byte string larger than a box, read on chain by range       |
| [`projects/superbox`](../superbox)       | Superbox 2.x                                                    |

The engine does not read the boxes that the other four libraries write, and they do not read its boxes. It has no call that reads: a record is read from its box, off chain with `readEngineList` or on chain by the contract that owns the list.

## How it works

A list is the box `<stem>.meta` and up to two parts:

- **A sequence:** items of `w` bytes in page boxes `<stem>[id]`. The page directory is the end of the meta box.
- **A slot store:** records of `r` bytes in boxes `<stem>.slots[n]`. Each box starts with a bitmap of its live slots.

| Layout       | `w`              | `r`         | The older library that has this shape |
| ------------ | ---------------- | ----------- | ------------------------------------- |
| blob         | 1                | 0           | BlobStorage                           |
| dense list   | record size      | 0           | Superbox 2.x                          |
| slot list    | 0                | record size | PackedList                            |
| ordered list | id width, 1 to 4 | record size | OrderedList, `ordered-list/fixed`     |

The caller says where a change goes: which page, which offset, which slot id. The contract does the change and checks the structure. It never searches, so the cost of a call does not grow with the list.

## Use

A contract imports the functions it needs. They act on the boxes of the calling app.

```ts
import { create, insert, set } from "list-engine";

create(Bytes("q_scores"), 2, 16, Bytes("(uint64,uint64)"));
insert(Bytes("q_scores"), 0, true, 0, ids, records);
set(Bytes("q_scores"), 0, 3, record);
```

The `ListEngine` contract in `src/listengine.algo.ts` holds the same functions as ABI methods. Off chain, `EngineBuilder` turns the edits of a list into calls:

```ts
import { ListEngineClient } from "list-engine/client";
import { encodeIds, EngineBuilder, readEngineList } from "list-engine/layout";

const { appClient: client } = await ListEngineClient.create.bare({
  algod,
  sender,
});
const builder = new EngineBuilder(
  "q_scores",
  await readEngineList(algod, client.appId, "q_scores"),
);
builder.create(2, 16, "(uint64,uint64)");
builder.insertItems(0, encodeIds(builder.freeIds(2), 2), records);
for (const call of builder.ops) {
  // one method call for each: `callParams` in `test/harness.ts` maps them
}
```

| Import               | What it is                                                            |
| -------------------- | --------------------------------------------------------------------- |
| `list-engine`        | the library functions, for a contract                                 |
| `list-engine/client` | the typed client of the `ListEngine` contract                         |
| `list-engine/layout` | off chain: box names, `readEngineList`, the model and `EngineBuilder` |

## Calls

Every function takes the stem of the list first. The contract has a method of the same name for each, and no other.

| Function                                                         | What it does                                                                                                                      |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `create(stem, w, r, recordType)`                                 | creates the empty list; `recordType` is the ARC-4 type of a record, kept for readers                                              |
| `insert(stem, page, fresh, offset, items, records)`              | adds items at `offset` of a page, in a new page with `fresh`; with a slot store, `items` are slot ids and `records` their records |
| `remove(stem, page, offset, n, ids)`                             | removes `n` items at `offset` of a page and frees the slots that they name; without a sequence, frees the slots `ids`             |
| `set(stem, page, at, data)`                                      | overwrites the record of the live slot `at`; without a slot store, the items at `at` of a page                                    |
| `move(stem, fromPage, fromOffset, n, toPage, toFresh, toOffset)` | moves `n` items of the sequence; the target is named as the directory is once the items are taken out                             |
| `drop(stem, maxBoxes)`                                           | deletes up to `maxBoxes` boxes of the list, the meta box last; returns 1 while boxes are left                                     |

- A page is a number in the directory, counted from 0, not the id in the name of its box.
- A page that loses its last item is deleted. Splitting a page is a `move` into a fresh page; merging two is a `move` of all the items of one.
- A slot id is 4 bytes in a call on a slot list and `w` bytes on an ordered list. The engine takes ids of 1 to 4 bytes; the tests use 2 and 4 only.
- A list that is being dropped takes no call but `drop`.
- The functions buy the opcode budget of their loops from the fee credit of the group. The contract adds what the later calls of its group brought, so that a heavy call does not leave them short. See "The opcode budget".

## Errors

| Error         | Meaning                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------- |
| `ERR:EXISTS`  | the list exists already                                                                                         |
| `ERR:NEXIST`  | no such list, or it is being dropped                                                                            |
| `ERR:SIZE`    | `create` with no part, an item over 2,048 bytes, a record over 2,047, or ids over 4 bytes                       |
| `ERR:DATALEN` | bytes that are not whole items, records that do not match the ids, or an argument that the layout does not take |
| `ERR:OOB`     | a page that is not in the directory, or a place past the end of a page                                          |
| `ERR:FULL`    | a page would pass 2,048 bytes, or a count 4,294,967,295                                                         |
| `ERR:PAGEID`  | the list has had 65,535 pages                                                                                   |
| `ERR:SKIP`    | a new slot id that is not the next unused one                                                                   |
| `ERR:INUSE`   | a slot id that is live                                                                                          |
| `ERR:DEAD`    | a slot to free or to overwrite that is not live                                                                 |

## Boxes

The stem is the whole name of the list. The engine puts no prefix in front; the tests use `s_`, `p_`, `q_` and `b_` as part of the stem. The names are in ARC-87 notation: `.` for a nested key and `[n]` for a box number.

| Box                 | Content                                                            |
| ------------------- | ------------------------------------------------------------------ |
| `<stem>.meta`       | the header, the ARC-4 type of a record, and the page directory     |
| `<stem>[<id>]`      | a page: its items, side by side                                    |
| `<stem>.slots[<n>]` | the slots `n * perBox` on: a bitmap of the live ones, then records |

The meta box:

| At  | Bytes | Value                                               |
| --- | ----- | --------------------------------------------------- |
| 0   | 1     | state: `01` live, `81` being dropped                |
| 1   | 2     | `w`                                                 |
| 3   | 2     | `r`                                                 |
| 5   | 2     | `perBox`, the slots in one slot box                 |
| 7   | 4     | the items of the sequence, or the live slots        |
| 11  | 4     | the slot ids ever used: the next unused id          |
| 15  | 2     | the next unused page id                             |
| 17  | 2     | the pages                                           |
| 19  | 2     | where the page directory starts                     |
| 21  |       | the ARC-4 type of a record, then the page directory |

- **The directory** has 4 bytes for each page, in the order of the list: the id of the page box and the number of its items, 2 bytes each.
- **A page** is as long as its items and at most 2,048 bytes.
- **A slot box** holds `perBox = 16384 / (8 * r + 1)` slots, rounded down: 127 records of 16 bytes. Its bitmap has a bit for each, most significant bit first. The box ends after its last live slot, and a box with no live slot is deleted. A free slot below a live one keeps its bytes until it is used again.
- **The deposit follows from the content.** The size of every box follows from the items and the live slots, so `engineDeposit` works out the minimum balance of a list from what it holds. The tests compare it with the app account after every call.

## What the contract checks and what the client decides

The contract checks, in every call:

- the list exists and is not being dropped;
- the bytes are whole items, and a record comes with every slot id;
- the place is in the directory and inside its page, and the page stays within 2,048 bytes;
- a slot id that is allocated is free, and is a freed id or the next unused one; a slot that is freed or overwritten is live.

So no call leaves a page whose size differs from the directory, a count that differs from the pages, a slot that is allocated or freed twice, or an ordered list in which an id has no record or a record no id.

The client decides, and the contract does not check:

- which page and which offset a change goes to. A call names a place, not a record: if another call changes the list first, the place may hold another record;
- how full a page is kept, and when pages are split and merged;
- which free slot id is used next;
- how an edit is cut into calls, and how the calls are grouped.

`EngineBuilder` in `list-engine/layout` is one such policy. It puts at most 1,900 bytes of items and records in a call, fills a page up to that, splits a page that an insert would overflow, takes the lowest free ids, and names at most 200 slots in a call. `applyEngineOp` is the contract call for call, with its error codes.

The `ListEngine` contract lets anyone call it. A contract that owns its lists imports the functions and guards them itself.

## The older layouts on the engine

| Older library                     | Here         | What is the same                                                          | What differs                                                                                                 |
| --------------------------------- | ------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Superbox 2.x                      | dense list   | records side by side in boxes of different lengths, in order              | the client names the box, so no call walks the lengths; an insert in the middle; pages of 2,048 bytes only   |
| PackedList                        | slot list    | a record costs its bytes and a share of a box; ids are stable             | no order, no `get`, no `compact`; a freed slot is reused by its id; a bitmap bit for every slot, used or not |
| OrderedList, `ordered-list/fixed` | ordered list | stable ids in an order index, records in slot boxes of bitmap and records | no read by id or by position; the client names the page; no janitor                                          |
| BlobStorage                       | blob         | the bytes of one string in boxes                                          | pages of different lengths and of 2,048 bytes at most; an insert and a removal in the middle; no `read`      |

Variable-size records have no layout here: they stay with the default entry point of OrderedList.

## Costs

Measured on LocalNet (node 5.1.1) through the `ListEngine` contract; `npx vitest run test/bench.localnet.test.ts` repeats the measurement, with lists of 10,000 records of 8, 16, 32 and 64 bytes and a blob of 1 MiB. The figures of the older libraries were measured on the same LocalNet with the benchmark of each project, and are the figures that their READMEs have.

**The program** is 2,402 bytes of approval program and 4 of clear program, which takes 1 extra page, with 6 methods. It compiles to AVM 11, as PackedList and BlobStorage do.

**Deposit** in microAlgo for each record, in lists of 10,000 records:

| Record size | Dense list | Dense list, full pages | Slot list | Ordered list, 2-byte ids | Ordered list, 4-byte ids | PackedList | OrderedList fixed, 2-byte ids | OrderedList fixed, 4-byte ids |
| ----------- | ---------: | ---------------------: | --------: | -----------------------: | -----------------------: | ---------: | ----------------------------: | ----------------------------: |
| 8 bytes     |      3,236 |                  3,234 |     3,288 |                    4,097 |                    4,906 |      3,227 |                         4,103 |                         4,917 |
| 16 bytes    |      6,472 |                  6,467 |     6,524 |                    7,333 |                    8,142 |      6,454 |                         7,338 |                         8,153 |
| 32 bytes    |     12,947 |                 12,935 |    13,001 |                   13,810 |                   14,619 |     12,910 |                        13,816 |                        14,630 |
| 64 bytes    |     25,903 |                 25,874 |    25,961 |                   26,770 |                   27,579 |     25,824 |                        26,775 |                        27,590 |

- The lists are loaded with the calls of `EngineBuilder`, which fills a page with 1,900 bytes. "Full pages" is a dense list loaded by hand with pages of 2,048 bytes.
- A dense list costs 7 to 79 microAlgo for a record more than PackedList: the directory has 4 bytes for each page, and the builder leaves pages short.
- A slot list costs 61 to 137 microAlgo more than PackedList: its boxes hold one record less for the bitmap.
- An ordered list costs 5 to 11 microAlgo less than the fixed slots of OrderedList.

**Calls** on a list of 10,000 records of 16 bytes. A plan is the calls of `EngineBuilder` for one edit, simulated as one group on the list as the load left it. The least fee is the minimum fee for each call and for each 700 opcodes past what the calls bring; the fee paid is what the composer of `@algosdk/transaction-composer` sets for the group.

| Layout                   | Edit                          | Calls | Opcodes | Least fee | Fee paid |
| ------------------------ | ----------------------------- | ----: | ------: | --------: | -------: |
| Dense list               | append one                    |     1 |     366 |     1,000 |    1,000 |
|                          | insert one in the middle      |     2 |   1,003 |     2,000 |    2,000 |
|                          | insert 100 in the middle      |     3 |   1,369 |     3,000 |    3,000 |
|                          | move one to the head          |     1 |     637 |     1,000 |    2,000 |
|                          | overwrite one                 |     1 |     330 |     1,000 |    1,000 |
|                          | remove one in the middle      |     1 |     353 |     1,000 |    1,000 |
|                          | remove 100 in the middle      |     2 |     706 |     2,000 |    2,000 |
| Slot list                | append one                    |     1 |     463 |     1,000 |    1,000 |
|                          | append 100                    |     2 |   5,018 |     8,000 |    8,000 |
|                          | overwrite one                 |     1 |     191 |     1,000 |    1,000 |
|                          | remove one in the middle      |     1 |     395 |     1,000 |    1,000 |
|                          | remove 100 in the middle      |     1 |   6,793 |    10,000 |   11,000 |
|                          | remove one and reuse its slot |     2 |     852 |     2,000 |    2,000 |
| Ordered list, 4-byte ids | append one                    |     1 |     658 |     1,000 |    2,000 |
|                          | insert one in the middle      |     2 |   1,295 |     2,000 |    3,000 |
|                          | insert 100 in the middle      |     3 |   6,045 |     9,000 |   10,002 |
|                          | move one to the head          |     1 |     637 |     1,000 |    2,000 |
|                          | move 100 to the head          |     1 |     637 |     1,000 |    2,000 |
|                          | overwrite one                 |     1 |     191 |     1,000 |    1,000 |
|                          | remove one in the middle      |     1 |     591 |     1,000 |    2,000 |
|                          | remove 100 in the middle      |     1 |   6,989 |    10,000 |   11,000 |

- With 2-byte ids the ordered list costs 0 to 38 opcodes less in every row but one: an insert of 100 in the middle is 2 calls, 5,389 opcodes and 9,000 microAlgo paid.
- An insert in the middle is two calls or more because the pages of the load are full by the measure of the builder: it splits one with a `move` first.
- "Move 100 to the head" moves 100 ids from the start of the page in the middle of the directory to a new page at the head, in one call. A run that crosses a page takes a call for each page.
- The fee paid is above the least fee where the engine buys budget for the worst case of a step and does not use it.
- With records of 64 bytes a removal of 100 in the middle is 2 calls: 7,450 opcodes and 12,000 microAlgo paid in the slot list, 7,804 and 7,842 opcodes and 12,000 microAlgo paid in the ordered lists with 2-byte and 4-byte ids. Before the fix of the opcode budget these three plans could not be built.

**The same edits in the older libraries**, on 10,000 records of 16 bytes, in opcodes. These take a position or an index and find the place on chain; the engine is told the place, and what the client does to find it is not in its figures.

| Edit                     | PackedList | OrderedList fixed, 4-byte ids | Engine, slot list | Engine, ordered list, 4-byte ids |
| ------------------------ | ---------: | ----------------------------: | ----------------: | -------------------------------: |
| append one               |        360 |                           977 |               463 |                              658 |
| overwrite one            |        168 |                           281 |               191 |                              191 |
| remove one               |        240 |                         1,571 |               395 |                              591 |
| insert 100 in the middle |          – |                         2,697 |                 – |                            6,045 |
| remove 100 in the middle |          – |                        17,721 |             6,793 |                            6,989 |
| move 100 to the head     |          – |                         1,361 |                 – |                              637 |
| read by index or by id   |        159 |                           267 |           no call |                          no call |

**A call names its page**, so its cost is that of one page whatever the list holds. Opcodes on dense lists of 8-byte records in pages of 8, where the last page has room for one more, as in the benchmark of PackedList:

| Pages | Append one | Overwrite the first | Overwrite the last | Remove the last |
| ----- | ---------: | ------------------: | -----------------: | --------------: |
| 1     |        347 |                 311 |                311 |             334 |
| 10    |        347 |                 311 |                311 |             334 |
| 100   |        366 |                 311 |                330 |             353 |

The 19 opcodes more at 100 pages are a digit more in the name of the page box.

**The load** of 10,000 records of 16 bytes:

|                               | Calls | Opcodes | Least fee, microAlgo | Fees paid, microAlgo |
| ----------------------------- | ----: | ------: | -------------------: | -------------------: |
| Dense list                    |    85 |  38,210 |               85,000 |               85,000 |
| Dense list, full pages        |    79 |  35,486 |               79,000 |               79,312 |
| Slot list                     |   106 | 457,812 |              737,000 |              802,000 |
| Ordered list, 2-byte ids      |   105 | 476,742 |              762,000 |              779,000 |
| Ordered list, 4-byte ids      |   106 | 479,278 |              738,000 |              843,000 |
| PackedList                    |    40 |  21,752 |               40,000 |         not measured |
| OrderedList fixed, 2-byte ids |    40 | 140,062 |              223,000 |         not measured |
| OrderedList fixed, 4-byte ids |    40 | 167,312 |              260,000 |         not measured |

- The engine checks and sets the bit of every slot on its own, so a load into slots costs 46 to 48 opcodes for a record: 2.9 to 3.4 times the opcodes of the fixed slots of OrderedList, and 21 times those of PackedList.
- The fees paid are what the sender lost. The load in full pages paid 79,312 microAlgo for 79 calls: 1,004 for each of the 78 calls that carry a page of 2,048 bytes and 1,000 for the last. The upload of the blob in pages of 2,048 bytes paid 1,004 for each of its 512 calls, and the upload in pages of 1,900 bytes 1,000 for each. The README of `projects/blob` reports a surcharge on the argument bytes of a call past the first 2,048; whether the 4 microAlgo are that surcharge was not checked.
- The benchmarks of the older libraries report the least fee only.

**A blob** of 1 MiB:

|                          | Engine, pages of 1,900 bytes | Engine, pages of 2,048 bytes | BlobStorage, chunks of 2,048 bytes |
| ------------------------ | ---------------------------: | ---------------------------: | ---------------------------------: |
| Boxes of bytes           |                          552 |                          512 |                                512 |
| Calls of the upload      |                          552 |                          512 |                                 66 |
| Transactions in a call   |                            1 |                            1 |                                  2 |
| Opcodes of a call        |                          492 |                          492 |                              2,059 |
| Fees of the upload       |                   0.552 Algo |                   0.514 Algo |                         0.356 Algo |
| Deposit                  |                  424.08 Algo |                  423.74 Algo |                        422.92 Algo |
| Deposit beyond the bytes |                    4.65 Algo |                    4.31 Algo |                          3.49 Algo |

- A call of the engine fills one page; a call of BlobStorage carries 16,000 bytes in its benchmark, as its README says.
- With pages of 2,048 bytes the engine holds 0.82 Algo more than BlobStorage: 1,600 microAlgo for each of the 512 entries of the directory.
- The meta box is 2,073 bytes at 512 pages and 2,233 at 552. The last call of the upload in pages of 2,048 bytes needed 3 box references. The last call of the upload in pages of 1,900 bytes needed 2: its page has 1,676 bytes.

## The opcode budget

A call buys the opcodes that it needs beyond its own 700 at checks along the way (`ensureBudget`). A check guarantees a budget, and the code up to the next check spends some of it.

- **The defect.** The engine as it was first copied here had three checks that asked for less than the code after them can spend. A call then failed with "dynamic cost budget exceeded" for some standings of the budget and passed for others, whatever fee it paid. The benchmark of this project found it: it could not build a removal of 100 records of 64 bytes in the slot list and in both ordered lists. On a slot list of 62 records of 64 bytes, the calls that free the slots from `k` to the end were rejected for `k` = 6 and 16.
- **The fix.** It was confirmed on StoreKit's Crate from execution traces and fixed there. `src/index.algo.ts` is the fixed engine: the `BUDGET_*` constants at its head say what each check asks for, and a run of slots has a check before the name of its box is built. The contract asks for 20 opcodes more than the later calls of its group brought, for its own return.
- **The tests.**
  - `test/budget.localnet.test.ts` is the budget test of StoreKit on this contract. It simulates 165 plans with execution traces. For every stretch between two checks it compares what the earlier check guarantees with what the stretch spends, with an allowance of 19 opcodes for each further digit of a box number. No plan was rejected. The smallest margin at the longest box numbers is 18 opcodes, in the return of a call.
  - `test/listengine.localnet.test.ts` sends the 62 calls that free the slots from `k` to the end. Each is taken, and the boxes and the minimum balance are those of the model after each.
  - The benchmark fails on a plan that cannot be built. It builds every plan, on lists of 10,000 records of 8, 16, 32 and 64 bytes.
- **What the fix costs.** A call takes 2 opcodes more, and a call on slots 12 more for each run. The load of 10,000 records of 16 bytes into a slot list paid 802,000 microAlgo where it paid 793,000. No deposit changed.

## Open problems

1. **A page id is never used again.** `insert` and `move` reject a fresh page with `ERR:PAGEID` once the next unused page id is 65,535 (`assert(id < 65535, "ERR:PAGEID")` in `src/index.algo.ts`), whatever the list holds then. This is read from the code; no list was taken there.
2. **The directory is in the meta box**, 4 bytes for each page after a header of 21 bytes and the record type. A call needed a third box reference when the meta box and a page of 2,048 bytes came to 4,121 bytes together, at 512 pages. The largest list built here has 552 pages. How many references a call needs with more pages was not measured.
3. **A contract cannot ask the engine for a record.** It reads the box of a slot by arithmetic, as `set` does. For the record at a position it must read the directory itself.
4. **Two clients that edit one list** each name places in the list that they read. The contract checks that a place exists, not that it still holds the record that the client meant.
5. **Lists written by the other four libraries are not read**, and there is no call that converts one.
6. **Id widths of 1 and 3 bytes** are taken by `create` and are not tested.

## Limits

- A page and a slot box are at most 2,048 bytes: one box reference. An item is at most 2,048 bytes and a record 2,047.
- The ids of an ordered list are 1 to 4 bytes (`ERR:SIZE` above that); the tests use 2 and 4 only. With 2-byte ids a list holds 65,536 records.
- A list holds at most 4,294,967,295 items, and creates at most 65,535 pages in its life. Both limits are read from the code and were not reached in a test.
- A box name is at most 64 bytes, of which `.slots[<n>]` or `[<id>]` are the end.
- `EngineBuilder` takes records of up to 1,896 bytes: one record and its id in a call of 1,900 bytes. The contract takes what an app call carries: an item of 2,048 bytes is one argument in the tests.

## Develop

```sh
npm install
npm run build       # compile the contract, generate and compile the client
npm run typecheck
npm run lint
npm test            # needs a LocalNet: algod on 4001, KMD on 4002
```

The tests are LocalNet tests in `test/*.localnet.test.ts`. Every call goes to the contract and to the model; after each, taken or rejected, the boxes of the list and the minimum balance of the app are those of the model, and a rejected call has the error code of the model. A call that is taken touches the boxes that the model names and uses no more opcodes than the model allows for. `test/budget.localnet.test.ts` reads execution traces: see "The opcode budget". The last test of `test/listengine.localnet.test.ts` makes its calls up from random numbers: 5 apps of 30 to 60 calls each with seed 1, or `FUZZ_RUNS` apps with seed `FUZZ_SEED`. `test/bench.localnet.test.ts` prints the cost tables; `BENCH_RECORDS` and `BENCH_BLOB_BYTES` set other sizes.

Design notes are in [`ANALYSIS.md`](../../ANALYSIS.md) and [`docs/storage-tiers-research.md`](../../docs/storage-tiers-research.md).
