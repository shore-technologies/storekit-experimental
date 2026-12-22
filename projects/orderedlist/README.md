# ordered-list

OrderedList stores records in an Algorand app and keeps their order in a separate index of stable ids. It has two slot layouts: variable-size records are resized and removed in place, while fixed-size records use a compact occupancy bitmap and raw record bytes.

It is one of the three storage tiers of this repository:

| Tier        | Project                                | Use it for                                                     |
| ----------- | -------------------------------------- | -------------------------------------------------------------- |
| PackedList  | [`projects/packedlist`](../packedlist) | fixed-size records, append-mostly, with no per-record overhead |
| OrderedList | this project                           | records that are inserted, moved, resized or removed           |
| BlobStorage | [`projects/blob`](../blob)             | one byte string larger than a box                              |

An insert, a move or a remove edits the index and leaves live records in their slots. Use PackedList when order is append-mostly or caller-managed; use OrderedList when stable ids, ordered edits or on-chain position reads matter. Choose the fixed slot layout when each record has one small, unchanging size.

## Use

A contract imports the functions it needs. They act on the boxes of the calling app.

```ts
import { create, insert, get } from "ordered-list";

create("bears", 64, 4, "(uint64,string)");
const ids = insert("bears", 0, run, Bytes());
const bear = get("bears", op.extractUint32(ids, 0));
```

A run of records is one byte string: each record is a 2-byte length followed by its bytes.

For fixed-size records, import `ordered-list/fixed`. Its run is raw bytes back to back, with no length prefixes:

```ts
import { create, insert, get } from "ordered-list/fixed";

create("shuffle", 16, 4, "uint64,uint64");
const ids = insert("shuffle", 0, records, Bytes());
const value = get("shuffle", op.extractUint32(ids, 0));
```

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

| Import                      | What it is                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------- |
| `ordered-list`              | the library functions, for a contract                                                 |
| `ordered-list/fixed`        | the same names for fixed-size records; raw runs and fixed-length `set`                |
| `ordered-list/core`         | the same functions with the id of the app that owns the boxes as their first argument |
| `ordered-list/order`        | the shared header and order-index functions                                           |
| `ordered-list/fixed-client` | the typed client of the `FixedOrderedList` contract                                   |
| `ordered-list/maintenance`  | `compactOrder`, `trimSlots` and `unspill`, for a janitor contract                     |
| `ordered-list/client`       | the typed client of the `OrderedList` contract                                        |
| `ordered-list/janitor`      | the typed client of the `OrderedListJanitor` contract                                 |
| `ordered-list/layout`       | off chain: box names, run encoding, `readList` and `touched`                          |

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

## Fixed-size slots

`ordered-list/fixed` exports the same operations. Its differences are:

- `create(name, recordSize, idWidth, recordType)` takes a record size from 1 to 2,047 bytes; it never changes.
- `insert` takes whole records concatenated as raw bytes. `set` takes exactly one record of `recordSize` bytes.
- A slot box starts with a most-significant-bit-first occupancy bitmap, then fixed-size records. The record offset is `ceil(slotsPerBox / 8) + slot * recordSize`, and `slotsPerBox = floor(16384 / (8 * recordSize + 1))`.
- Removing a record clears its bit and moves no bytes. Trailing free slots are cut from the box in the same call; an interior hole keeps its bytes until reused.
- There are no spill boxes. A call by id touches `q_<name>.meta` and `q_<name>.slots[id / slotsPerBox]`.
- A list has no automatic free-list walk. The client can get the lowest free ids below `slotHigh` from `freeIds(state, n)` and pass their encoded ids in `reuse`.

```ts
import { encodeIds, freeIds, readList } from "ordered-list/layout";
import { insert } from "ordered-list/fixed";

const state = await readList(algod, appId, "shuffle");
const reuse = freeIds(state, records.length / recordSize);
insert("shuffle", pos, rawRecords, encodeIds(reuse, idWidth));
```

The `FixedOrderedList` contract and `FixedOrderedListClient` have their own entry point and artifacts. They share the order index and janitor format with `OrderedList`; slot calls reject a list created in the other layout with `ERR:LAYOUT`.

## Errors

| Error                     | Meaning                                                                                 |
| ------------------------- | --------------------------------------------------------------------------------------- |
| `ERR:EXISTS`              | the list exists already, or is still being dropped                                      |
| `ERR:NEXIST`              | no such list                                                                            |
| `ERR:IDWIDTH`, `ERR:SIZE` | invalid id width; variable size hint over 4,094 or fixed record size outside 1–2,047    |
| `ERR:DATALEN`             | malformed run, oversized variable record, non-whole fixed run or wrong fixed `set` size |
| `ERR:OOB`                 | a position past the end of the list                                                     |
| `ERR:DEAD`                | the id is not live                                                                      |
| `ERR:INUSE`               | an id named for reuse is live                                                           |
| `ERR:IDFULL`              | the list has no fresh id left                                                           |
| `ERR:RUNLEN`              | a run of more than 2,048 bytes of ids                                                   |
| `ERR:LAYOUT`              | a slot operation or janitor operation uses the other slot layout                        |
| `ERR:HINT`                | `remove_id`'s position does not hold the id supplied                                    |

## Boxes

Every box of the list `name` starts with `q_<name>`, in ARC-87 notation: `.` for a nested key and `[n]` for a box number. Only the names follow ARC-87; a box holds many records.

| Box                        | Content                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------- |
| `q_<name>.meta`            | header, record type string, then the page directory                                     |
| `q_<name>.order[<pageId>]` | order page: ids, 2 or 4 bytes each                                                      |
| `q_<name>.slots[<n>]`      | variable: count, end-offset table and record bytes; fixed: occupancy bitmap and records |
| `q_<name>.spill[<id>]`     | one variable-size record that does not fit in its slot box                              |

- **A prefix for each tier.** `p_` is PackedList, `q_` is OrderedList and `b_` is BlobStorage, so a reader knows the layout from the name of a box, and lists of two tiers with one name share no box.
- **Clear segment names.** `.order[n]` costs 4 bytes more in each box name than `.o[n]` would: 1,600 microAlgo for a box, about 0.2% of the deposit of a full list. Name bytes are not what a list runs out of.
- **A caller escapes its own name.** The library puts the prefix and the segment around the name as given. A name that contains `.`, `[`, `]`, `$` or `{` is escaped as ARC-87 requires before the call.
- **A call by id names its boxes without a read.** Every layout uses the slot box `id / slotsPerBox`; variable-size lists may also use `spill[id]`. Fixed-size lists never have spill boxes. `touched` in `ordered-list/layout` gives the boxes of any call from the state that `readList` returns; the tests send every call with these boxes and no others.

### Layout

The header has fixed offsets, so a write updates its counters in place:

| Field         | Bytes | Meaning                                                   |
| ------------- | ----- | --------------------------------------------------------- |
| `layout`      | 1     | 1 variable-size; 2 fixed-size; high bit marks a drop      |
| `idWidth`     | 1     | 2 or 4                                                    |
| `slotsPerBox` | 2     | ids of one slot box                                       |
| `slotFill`    | 2     | variable: slot-box fill target, 1,536; fixed: record size |
| `pageCap`     | 2     | most ids of one order page, `2048 / idWidth`              |
| `pageFill`    | 2     | the ids that an append fills a page to, 75% of `pageCap`  |
| `count`       | 4     | live records                                              |
| `slotHigh`    | 4     | first id above every live id                              |
| `nextPageId`  | 2     | next order page id                                        |
| `pageCount`   | 2     | directory entries                                         |
| `dirOffset`   | 2     | where the directory starts                                |

The record type string follows, then the directory: `(pageId, count)` in 4 bytes for each order page, in order.

- **Order pages** hold ids in the order of the list. An insert that would take a page past its capacity cuts it into pages of 75% or less. A remove deletes a page that it empties and joins the page with a neighbour when the two fit in 75%.
- **Variable slot boxes** hold the records of `slotsPerBox` consecutive ids. A table entry is the end offset of a record, with one bit for live and one for spilled, so a resize splices the bytes and shifts the later offsets, 32 of them in one wide addition. A slot box holds no dead bytes.
- **Fixed slot boxes** hold an occupancy bitmap followed by whole records; the bits are the only record of free slots. They fill to the 2,048-byte limit and have no spill boxes.
- **Slack is headroom, not padding.** Variable-size appends fill pages and slot boxes to 75%; fixed-size boxes fill completely. No zero byte holds deposit.
- **A record that does not fit** in its slot box goes to its spill box and stays there until the janitor brings it home.

## Limits

- A variable-size record is 0 to 4,094 bytes; a fixed-size record is 1 to 2,047 bytes. Larger values belong in BlobStorage.
- A run is at most 2,048 bytes of ids: 512 records with 4-byte ids, or 1,024 with 2-byte ids. The app-call argument limit can further reduce the number of large fixed-size records in one run.
- An order page and either kind of slot box are at most 2,048 bytes, so one box reference covers each. A variable spill box over 2,048 bytes needs two.
- The page directory is in the header box, and a call by position walks it. See the cost of a page below.
- The contracts compile to AVM 13 (consensus v42 or later).

Three limits are those of an app call, not of the library:

- An ABI argument carries two length bytes of its own. A variable-size run is at most 4,094 encoded bytes, and a record in it at most 4,092; a fixed raw run is at most 4,094 bytes.
- A return value is a log, and the logs of one call hold 1,024 bytes. `get` and `get_at` of the contract return a record of at most 1,018 bytes, and `insert` returns at most 254 ids of 4 bytes or 509 ids of 2 bytes. Read a longer record from its box with `readList`.
- A call that reads a box by position cannot name the box before it knows the id. A client keeps the state that `readList` returned, or simulates the call.

## Janitor

Page splits and merges run inside the write that needs them. Three jobs need no write and are left to a separate app, `OrderedListJanitor`, so that the host program stays small:

| Method                                           | What it does                                                                                       |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `compact_order(app, name, from_page, max_pages)` | packs the order pages to 75% and numbers them from 0; returns the index to go on from, 0 when done |
| `trim_slots(app, name, max_boxes)`               | lowers the first fresh id past slot boxes at the end that no longer exist                          |
| `unspill(app, name, id)`                         | brings a variable-size spilled record home when the box has room                                   |

- Every call leaves a valid list. A job may stop after any call, and the host may write between two calls.
- No call changes the id or the bytes of a record.
- Only the creator of the janitor may call it.
- `compact_order` leaves a page that holds more than 75% as it is: the insert that fills it splits it.
- `trim_slots` handles both layouts; `unspill` returns `ERR:LAYOUT` for fixed-size lists.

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

Measured on LocalNet (node 5.1.1, consensus v43) through the test contracts. `npx vitest run test/bench.localnet.test.ts` repeats the OrderedList comparison; the matching PackedList cases are in `projects/packedlist/test/bench.localnet.test.ts`.

- **Opcodes** are what one call consumes, from a simulation with budget to spare. They include the opcodes of the contract around the library call.
- **Fee** is the least that pays for the call: 1,000 microAlgo for the transaction and for each 700 opcodes past the first. The contract buys budget for the worst layout, so it pays more.
- **Deposit** is what the call adds to the minimum balance of the app.

### Deposit at rest

MicroAlgo per record in lists of 10,000. The record bytes cost 400 microAlgo each; the rest is layout overhead.

| Record bytes | PackedList | Fixed, 2-byte ids | Fixed, 4-byte ids | Variable, 2-byte ids | Variable, 4-byte ids |
| ------------ | ---------- | ----------------- | ----------------- | -------------------- | -------------------- |
| 8            | 3,227      | 4,103             | 4,917             | 4,881                | 5,695                |
| 16           | 6,454      | 7,338             | 8,153             | 8,134                | 8,949                |
| 32           | 12,910     | 13,816            | 14,630            | 14,645               | 15,459               |
| 64           | 25,824     | 26,775            | 27,590            | 27,667               | 28,481               |

The fixed layout saves about 780 to 890 microAlgo per record against variable slots. A 2-byte id costs about 800 microAlgo per record; a 4-byte id costs about 1,600. PackedList stays leaner because it has no id or order index.

### Loading 10,000 records of 16 bytes

| Tier / slot layout   | Id width | Load opcodes | Load fees (microAlgo) | Deposit per record |
| -------------------- | -------- | ------------ | --------------------- | ------------------ |
| PackedList           | —        | 21,752       | 40,000                | 6,454              |
| OrderedList fixed    | 2 bytes  | 140,062      | 223,000               | 7,338              |
| OrderedList fixed    | 4 bytes  | 167,312      | 260,000               | 8,153              |
| OrderedList variable | 2 bytes  | 1,554,136    | 2,253,000             | 8,134              |
| OrderedList variable | 4 bytes  | 1,555,824    | 2,253,000             | 8,949              |

### Calls on 10,000 records of 16 bytes, 4-byte ids

| Call                                    | Variable opcodes / boxes      | Fixed opcodes / boxes       |
| --------------------------------------- | ----------------------------- | --------------------------- |
| Append one                              | 1,013 / 3                     | 977 / 3                     |
| Insert one in middle                    | 1,416 / 3                     | 1,380 / 3                   |
| Insert 100 in middle                    | 16,422 / 4                    | 2,697 / 4                   |
| Move one or 100 to head                 | 1,355 / 3                     | 1,361 / 3                   |
| Overwrite one record                    | 458 / 2                       | 281 / 2                     |
| Read by id                              | 294 / 2                       | 267 / 2                     |
| Read by position: first / middle / last | 631 / 3; 1,030 / 3; 1,400 / 3 | 606 / 3; 995 / 3; 1,346 / 3 |
| Remove one in middle                    | 1,617 / 3                     | 1,571 / 4                   |
| Remove 100 in middle                    | 11,761 / 4                    | 17,721 / 5                  |

- One-record reads and writes by id touch two boxes and do not walk the order directory.
- Fixed slots remove the per-record length parsing and make a 100-record insert much cheaper. They clear one bit per removed record; a 100-record remove is therefore more expensive than the variable layout in this measurement.
- Fees are included in the benchmark output for every operation. They vary with opcode budget and the number of touched boxes; the committed tests measure the full 8-, 16-, 32- and 64-byte sets under both id widths.

### Program size

Compiled approval-program bytecode, measured from the contracts in this project:

| Contract             | Bytes | Limit |
| -------------------- | ----: | ----: |
| `OrderedList`        | 7,049 | 8,192 |
| `FixedOrderedList`   | 5,900 | 8,192 |
| `OrderedListJanitor` | 2,091 | 8,192 |

### The cost of a page

A call by position walks the page directory. Measured on a list of 100,000 records in 261 order pages:

| Call                   | At the first page | At the last page | For each page | At 500 pages | Pages that fit in one group |
| ---------------------- | ----------------- | ---------------- | ------------- | ------------ | --------------------------- |
| `id_at`                | 401               | 7,459            | 27.1          | 13,947       | 6,999                       |
| `get_at`               | 631               | 7,737            | 27.3          | 14,269       | 6,943                       |
| `insert` of one record | 1,036             | 8,094            | 27.1          | 14,582       | 6,975                       |
| `remove` of one record | 1,029             | 8,189            | 27.5          | 14,771       | 6,876                       |
| `move` of one record   | 985               | 15,104           | 54.3          | 28,083       | 3,488                       |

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
