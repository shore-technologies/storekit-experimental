# ordered-list

OrderedList stores variable-size records in the boxes of an Algorand app. Records can be inserted, moved, resized and removed at any position, and each record has an id that does not change while it lives.

It is one of the three storage tiers of this repository:

| Tier        | Project                                | Use it for                                                     |
| ----------- | -------------------------------------- | -------------------------------------------------------------- |
| PackedList  | [`projects/packedlist`](../packedlist) | fixed-size records, append-mostly, with no per-record overhead |
| OrderedList | this project                           | records that are inserted, moved, resized and removed          |
| BlobStorage | [`projects/blob`](../blob)             | one byte string larger than a box                              |

An insert, a move or a remove edits a small index of ids and leaves the records where they are. The price is 6 to 7 bytes of deposit for each record on top of its own bytes.

## Use

A contract imports the functions it needs. They act on the boxes of the calling app.

```ts
import { create, insert, get } from "ordered-list";

create("bears", 64, 4, "(uint64,string)");
const ids = insert("bears", 0, run, Bytes());
const bear = get("bears", op.extractUint32(ids, 0));
```

A run of records is one byte string: each record is a 2-byte length followed by its bytes.

The `OrderedList` contract in `src/ordered-list.algo.ts` holds the same functions as ABI methods. Its typed client is generated from the ARC-56 file:

```ts
import { OrderedListClient } from "ordered-list/client";
import { encodeRun, decodeIds, readList } from "ordered-list/layout";

const { appClient: client } = await OrderedListClient.create.bare({
  algod,
  sender,
});
await client.call.create({
  args: { name: "bears", size_hint: 64n, id_width: 4n, record_type: "byte[]" },
  sender,
});
const { returnValue } = await client.call.insert({
  args: {
    name: "bears",
    pos: 0n,
    records: encodeRun(records),
    reuse: new Uint8Array(),
  },
  sender,
});
const ids = decodeIds(returnValue, 4);
const list = await readList(algod, client.appId, "bears");
```

| Import                     | What it is                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------- |
| `ordered-list`             | the library functions, for a contract                                                 |
| `ordered-list/core`        | the same functions with the id of the app that owns the boxes as their first argument |
| `ordered-list/maintenance` | `compactOrder`, `trimSlots` and `unspill`, for a janitor contract                     |
| `ordered-list/client`      | the typed client of the `OrderedList` contract                                        |
| `ordered-list/janitor`     | the typed client of the `OrderedListJanitor` contract                                 |
| `ordered-list/layout`      | off chain: box names, run encoding, `readList` and `touched`                          |

## Functions

Every function takes the name of the list first.

| Function                                      | What it does                                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `create(name, sizeHint, idWidth, recordType)` | creates an empty list; `idWidth` is 2 or 4 bytes                                               |
| `exists(name)`, `count(name)`                 | whether the list exists; its number of records                                                 |
| `insert(name, pos, records, reuse)`           | inserts a run before `pos` and returns the ids; the first records take the free ids of `reuse` |
| `remove(name, pos, n)`                        | removes `n` records from `pos` on and returns the new count                                    |
| `move(name, from, to, n)`                     | moves `n` records so that the first ends at `to`; writes no record                             |
| `get(name, id)`, `set(name, id, record)`      | reads and writes a record by id; `set` may change its length                                   |
| `idAt(name, pos)`, `getAt(name, pos)`         | the id and the record at a position                                                            |
| `firstFree(name, slotBox)`                    | the lowest free id of a slot box, for `reuse`                                                  |
| `drop(name, maxBoxes)`                        | deletes the list in steps; returns 0 when it is gone                                           |

- An id does not change while its record lives, whatever is inserted, moved or resized around it. After a remove the id is free, and an insert that names it takes it again.
- `sizeHint` is the expected size of a record. It sets how many ids share a slot box and never changes.
- `idWidth` 2 halves the index and allows 65,536 ids; `idWidth` 4 allows 2^32.
- The functions do not buy opcode budget. The `OrderedList` contract shows what each needs.
- A caller that knows only an id passes the position where it expects the record and checks it with `idAt`. The contract does this in `remove_id(name, id, pos)`, which fails with `ERR:HINT` when another record is there.

## Errors

| Error                     | Meaning                                                                       |
| ------------------------- | ----------------------------------------------------------------------------- |
| `ERR:EXISTS`              | the list exists already, or is still being dropped                            |
| `ERR:NEXIST`              | no such list                                                                  |
| `ERR:IDWIDTH`, `ERR:SIZE` | `create` with an id width other than 2 or 4, or a size hint over 4,094        |
| `ERR:DATALEN`             | a malformed run, a record over 4,094 bytes, or more ids to reuse than records |
| `ERR:OOB`                 | a position past the end of the list                                           |
| `ERR:DEAD`                | the id is not live                                                            |
| `ERR:INUSE`               | an id named for reuse is live                                                 |
| `ERR:IDFULL`              | the list has no fresh id left                                                 |
| `ERR:RUNLEN`              | a run of more than 2,048 bytes of ids                                         |

## Boxes

Every box of the list `name` starts with `q_<name>`, in ARC-87 notation: `.` for a nested key and `[n]` for a box number. Only the names follow ARC-87; a box holds many records.

| Box                        | Content                                                              |
| -------------------------- | -------------------------------------------------------------------- |
| `q_<name>.meta`            | header, record type string, then the page directory                  |
| `q_<name>.order[<pageId>]` | order page: ids, 2 or 4 bytes each                                   |
| `q_<name>.slots[<n>]`      | slot box: entry count, a table of end offsets, then the record bytes |
| `q_<name>.spill[<id>]`     | one record that does not fit in its slot box                         |

- **A prefix for each tier.** `p_` is PackedList, `q_` is OrderedList and `b_` is BlobStorage, so a reader knows the layout from the name of a box, and lists of two tiers with one name share no box.
- **Clear segment names.** `.order[n]` costs 4 bytes more in each box name than `.o[n]` would: 1,600 microAlgo for a box, about 0.2% of the deposit of a full list. Name bytes are not what a list runs out of.
- **A caller escapes its own name.** The library puts the prefix and the segment around the name as given. A name that contains `.`, `[`, `]`, `$` or `{` is escaped as ARC-87 requires before the call.
- **A call by id names its boxes without a read.** The slot box of an id is `id / slotsPerBox`, and its spill box is named after the id. `touched` in `ordered-list/layout` gives the boxes of any call from the state that `readList` returns; the tests send every call with these boxes and no others.

### Layout

The header has fixed offsets, so a write updates its counters in place:

| Field         | Bytes | Meaning                                                  |
| ------------- | ----- | -------------------------------------------------------- |
| `version`     | 1     | layout version, 1                                        |
| `idWidth`     | 1     | 2 or 4                                                   |
| `slotsPerBox` | 2     | ids of one slot box                                      |
| `slotFill`    | 2     | the size that an append fills a slot box to, 1,536       |
| `pageCap`     | 2     | most ids of one order page, `2048 / idWidth`             |
| `pageFill`    | 2     | the ids that an append fills a page to, 75% of `pageCap` |
| `count`       | 4     | live records                                             |
| `slotHigh`    | 4     | first id above every live id                             |
| `nextPageId`  | 2     | next order page id                                       |
| `pageCount`   | 2     | directory entries                                        |
| `dirOffset`   | 2     | where the directory starts                               |

The record type string follows, then the directory: `(pageId, count)` in 4 bytes for each order page, in order.

- **Order pages** hold ids in the order of the list. An insert that would take a page past its capacity cuts it into pages of 75% or less. A remove deletes a page that it empties and joins the page with a neighbour when the two fit in 75%.
- **Slot boxes** hold the records of `slotsPerBox` consecutive ids. A table entry is the end offset of a record, with one bit for live and one for spilled, so a resize splices the bytes and shifts the later offsets, 32 of them in one wide addition. A slot box holds no dead bytes.
- **Slack is headroom, not padding.** An append fills pages and slot boxes to 75% of 2,048 bytes; the rest is room to insert and grow. No zero byte holds deposit.
- **A record that does not fit** in its slot box goes to its spill box and stays there until the janitor brings it home.

## Limits

- A record is 0 to 4,094 bytes. Larger values belong in BlobStorage.
- A run is at most 2,048 bytes of ids: 512 records with 4-byte ids, 1,024 with 2-byte ids.
- An order page and a slot box are at most 2,048 bytes, so one box reference covers each. A spill box over 2,048 bytes needs two.
- The page directory is in the header box, and a call by position walks it. See the cost of a page below.
- The contracts compile to AVM 13 (consensus v42 or later).

Three limits are those of an app call, not of the library:

- An ABI argument carries two length bytes of its own, so through the `OrderedList` contract a run is at most 4,094 bytes and a record in it 4,092.
- A return value is a log, and the logs of one call hold 1,024 bytes. `get` and `get_at` of the contract return a record of at most 1,018 bytes, and `insert` returns at most 254 ids of 4 bytes or 509 ids of 2 bytes. Read a longer record from its box with `readList`.
- A call that reads a box by position cannot name the box before it knows the id. A client keeps the state that `readList` returned, or simulates the call.

## Janitor

Page splits and merges run inside the write that needs them. Three jobs need no write and are left to a separate app, `OrderedListJanitor`, so that the host program stays small:

| Method                                           | What it does                                                                                       |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `compact_order(app, name, from_page, max_pages)` | packs the order pages to 75% and numbers them from 0; returns the index to go on from, 0 when done |
| `trim_slots(app, name, max_boxes)`               | lowers the first fresh id past slot boxes at the end that no longer exist                          |
| `unspill(app, name, id)`                         | brings a spilled record back into its slot box when the box has room                               |

- Every call leaves a valid list. A job may stop after any call, and the host may write between two calls.
- No call changes the id or the bytes of a record.
- Only the creator of the janitor may call it.
- `compact_order` leaves a page that holds more than 75% as it is: the insert that fills it splits it.

The janitor reaches the boxes of the host with the `app_box_*` opcodes. They work only when both apps have the same creator and the host has switched its family box access on, which the `OrderedList` contract does in `set_family_access(on)`, for its creator only.

> [!WARNING]
> Family box access is all or nothing. While it is on, every app of the same creator can read and write every box of the host, lists or not. Switch it on and off in the group that runs the janitor:

```ts
new TransactionComposer({ getSuggestedParams })
  .addMethodCall(list.params.set_family_access({ args: { on: true }, sender }))
  .addMethodCall(
    janitor.params.compact_order({
      args: { app, name, from_page: 0n, max_pages: 8n },
      sender,
    }),
  )
  .addMethodCall(
    janitor.params.trim_slots({ args: { app, name, max_boxes: 8n }, sender }),
  )
  .addMethodCall(list.params.set_family_access({ args: { on: false }, sender }))
  .execute(algod);
```

## Costs

Measured on LocalNet (node 5.1.1, consensus v43) through the `OrderedList` contract, with 4-byte ids. `npx vitest run test/bench.localnet.test.ts` repeats the measurement.

- **Opcodes** are what one call consumes, from a simulation with budget to spare. They include the opcodes of the contract around the library call.
- **Fee** is the least that pays for the call: 1,000 microAlgo for the transaction and for each 700 opcodes past the first. The contract buys budget for the worst layout, so it pays more.
- **Deposit** is what the call adds to the minimum balance of the app.

Opcodes of one call, on lists of 16-byte records:

| Call                                        | 100 records | 1,000 records | 10,000 records | Boxes  | Fee (microAlgo) | Deposit (microAlgo) |
| ------------------------------------------- | ----------- | ------------- | -------------- | ------ | --------------- | ------------------- |
| Append one record                           | 924         | 943           | 981            | 3      | 2,000           | 8,800               |
| Insert one record at the head               | 976         | 995           | 1,014          | 3      | 2,000           | 8,800               |
| Move one record from the middle to the head | 924         | 973           | 1,316          | 2 to 3 | 2,000           | 0                   |
| Remove one record in the middle             | 1,233       | 1,203         | 1,565          | 3      | 2,000 to 3,000  | −8,000              |
| Resize one record by 8 bytes                | 571         | 493           | 512            | 2      | 1,000           | 3,200               |
| Read by id                                  | 190         | 190           | 209            | 2      | 1,000           | 0                   |
| Read by position, in the middle             | 530         | 557           | 919            | 3      | 1,000 to 2,000  | 0                   |

- A read or a write by id costs the same in a list of any length.
- A remove or a resize shifts the offsets of the later records of one slot box. With 2-byte records a slot box holds 383 of them, and the same remove costs 1,233 to 2,434 opcodes and the resize 571 to 1,370. With 64-byte records the figures are within 80 opcodes of the table.
- A removed record frees its bytes and its id at once. Its 2-byte table entry stays until the slots after it in the box are free too.

Deposit of a list at rest, for each record:

| Record size | Deposit (microAlgo) | Of which the record | Overhead |
| ----------- | ------------------- | ------------------- | -------- |
| 2 bytes     | 3,256               | 800                 | 2,456    |
| 16 bytes    | 8,949               | 6,400               | 2,549    |
| 64 bytes    | 28,481              | 25,600              | 2,881    |

The overhead is the 4-byte id, the 2-byte table entry and the share of the record in its boxes. A PackedList of the same records holds 7 to 224 microAlgo of overhead for each.

### The cost of a page

A call by position walks the page directory. Measured on a list of 100,000 records in 261 order pages:

| Call                   | At the first page | At the last page | For each page | At 500 pages | Pages that fit in one group |
| ---------------------- | ----------------- | ---------------- | ------------- | ------------ | --------------------------- |
| `id_at`                | 375               | 7,433            | 27.1          | 13,921       | 7,000                       |
| `get_at`               | 520               | 7,626            | 27.3          | 14,158       | 6,947                       |
| `insert` of one record | 1,004             | 8,062            | 27.1          | 14,550       | 6,976                       |
| `remove` of one record | 977               | 8,137            | 27.5          | 14,719       | 6,878                       |
| `move` of one record   | 946               | 15,065           | 54.3          | 28,044       | 3,488                       |

- The last two columns are extrapolated from the cost of a page; no list of that size was built.
- A group has 190,400 opcodes: 16 app calls and 256 top-ups of 700. A move walks the directory twice, so calls by position stop fitting in one group at about 3,400 order pages. That is 1.3 million records with 4-byte ids, and at that size one move costs the fees of a whole group, about 0.27 Algo.
- The size that the layout is meant for is 500 pages: 192,000 records with 4-byte ids. The header then fits in one box reference, a call by position costs about 14,500 opcodes (0.021 Algo) and a move 28,000 (0.04 Algo).
- A list of 2-byte ids has at most 65,536 records in 86 pages.
- Calls by id do not walk the directory.

## Develop

```sh
npm install
npm run build       # compile the contracts, generate and compile the clients
npm run typecheck
npm run lint
npm test            # needs a LocalNet: algod on 4001, KMD on 4002
```

The tests are LocalNet tests in `test/*.localnet.test.ts`. After each call they read every box of the list, check the boxes against each other and compare them with a reference model. `test/bench.localnet.test.ts` prints the cost tables.

Design notes and the options that were not built are in [`docs/storage-tiers-research.md`](../../docs/storage-tiers-research.md).
