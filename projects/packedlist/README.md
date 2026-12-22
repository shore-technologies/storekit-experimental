# packed-list

PackedList stores fixed-size records in the boxes of an Algorand app with no per-record overhead. The box and the offset of a record follow from its index by arithmetic, so a read costs the same anywhere in the list and the list has no size ceiling.

It is one of the three storage tiers of this repository:

| Tier        | Project                                  | Use it for                                                     |
| ----------- | ---------------------------------------- | -------------------------------------------------------------- |
| PackedList  | this project                             | fixed-size records, append-mostly, with no per-record overhead |
| OrderedList | [`projects/orderedlist`](../orderedlist) | records that are inserted, moved, resized and removed          |
| BlobStorage | [`projects/blob`](../blob)               | one byte string larger than a box                              |

PackedList is the layout of Superbox 2.x ([`projects/superbox`](../superbox)) reworked. It does not read lists that Superbox wrote; see [What changed from Superbox 2.x](#what-changed-from-superbox-2x).

## Use

A contract imports the functions it needs. They act on the boxes of the calling app.

```ts
import { create, append, get, remove } from "packed-list";

create("scores", 2048, 8, "uint64");
const high = append("scores", op.itob(7).concat(op.itob(9)));
const first = get("scores", high - 2);
remove("scores", high - 1);
```

The `PackedList` contract in `src/packed-list.algo.ts` holds the same functions as ABI methods. Its typed client is generated from the ARC-56 file:

```ts
import { PackedListClient } from "packed-list/client";
import { readList } from "packed-list/layout";

const { appClient: client } = await PackedListClient.create.bare({
  algod,
  sender,
});
await client.call.create({
  args: {
    name: "scores",
    max_box_size: 2048n,
    value_size: 8n,
    value_schema: "uint64",
  },
  sender,
});
await client.call.append({ args: { name: "scores", data }, sender });
const list = await readList(algod, client.appId, "scores");
```

| Import               | What it is                                                             |
| -------------------- | ---------------------------------------------------------------------- |
| `packed-list`        | the library functions, for a contract                                  |
| `packed-list/client` | the typed client of the `PackedList` contract                          |
| `packed-list/layout` | off chain: box names, slot and move encoding, `readList` and `boxesOf` |

## Functions

Every function takes the name of the list first. An index is the number of a slot, from 0.

| Function                                           | What it does                                                                              |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `create(name, maxBoxSize, valueSize, valueSchema)` | creates an empty list of records of `valueSize` bytes in data boxes of `maxBoxSize` bytes |
| `exists(name)`                                     | whether the list exists                                                                   |
| `meta(name)`                                       | the header: `valueSize`, `valuesPerBox`, `high`, `holes`, `valueSchema`                   |
| `count(name)`                                      | the number of live records, `high - holes`                                                |
| `append(name, data)`                               | appends whole records at the end; returns the new `high`                                  |
| `get(name, index)`, `set(name, index, value)`      | reads and overwrites the record of a live slot                                            |
| `locate(name, index)`                              | the data box of a slot and the offset of its record                                       |
| `isLive(name, index)`                              | whether the slot holds a record                                                           |
| `remove(name, index)`                              | flags the slot as deleted; returns the number of live records                             |
| `insert(name, slots, data)`                        | writes records into the deleted slots that it names                                       |
| `trim(name, maxBoxes)`                             | drops the deleted slots at the end; returns the new `high`                                |
| `compact(name, slots)`                             | fills the deleted slots that it names with records from the end; returns the moves        |
| `drop(name, maxBoxes)`                             | deletes the list in steps; returns 0 when it is gone                                      |

- `high` is the number of slots in use, the deleted ones included. Live records are at the indexes 0 to `high - 1`, less the deleted slots, so a caller that walks a list goes to `high` and skips the slots that are not live. `count` is not the upper bound.
- Slot indexes that a call takes or returns as bytes are 8 bytes each. `compact` returns 16 bytes for each move: the index that the record had, then the index that it has now.
- The functions do not buy opcode budget. The `PackedList` contract shows what each needs.

### Deleting and reclaiming

A `remove` flags the slot and stops. No record moves, no data box changes, and every other index stays as it is. The library never reuses, trims or compacts by itself, and an `append` always writes at the end. Three calls return space, when the caller asks:

| Call      | Space it returns                               | Moves a live record                                                 |
| --------- | ---------------------------------------------- | ------------------------------------------------------------------- |
| `insert`  | reuses the deleted slots that the caller names | no                                                                  |
| `trim`    | the deleted slots at the end of the list       | no                                                                  |
| `compact` | deleted slots anywhere                         | yes: the last record fills the slot, and the call returns each move |

- `compact` is the only call that changes the index of a live record. Anything that stored the old index applies the moves. A caller that never compacts keeps stable indexes.
- `compact` first drops the deleted slots at the end, and passes a named slot that this has dropped already.
- A host that wants a delete to release its space at once calls `remove` and `compact` in the same method.

### Keeping order

The library does not read a record, and the position of a record carries no meaning: `compact` may move it. A caller that needs order keeps its own index inside the record and sorts on read. An insert in the middle is then an `insert` into a deleted slot, or an `append`, with the index fields of the later records rewritten by `set`. When that is frequent, OrderedList is the better tier.

## Errors

| Error         | Meaning                                                                                                |
| ------------- | ------------------------------------------------------------------------------------------------------ |
| `ERR:EXISTS`  | the list exists already, or is still being dropped                                                     |
| `ERR:NEXIST`  | no such list                                                                                           |
| `ERR:SIZE`    | `create` with a record of 0 bytes, over 4,096 bytes or larger than the box, or a box over 32,768 bytes |
| `ERR:DATALEN` | data that is not whole records, or not one record for each named slot                                  |
| `ERR:OOB`     | an index at or past `high`                                                                             |
| `ERR:DLTD`    | the slot is deleted                                                                                    |
| `ERR:INUSE`   | a slot named for `insert` or `compact` is not deleted                                                  |

## Boxes

Every box of the list `name` starts with `p_<name>`, in ARC-87 notation: `.` for a nested key and `[n]` for a box number. Only the names follow ARC-87; a box holds many records.

| Box                  | Content                                                                        |
| -------------------- | ------------------------------------------------------------------------------ |
| `p_<name>.meta`      | the header, then the schema string                                             |
| `p_<name>[<n>]`      | data box `n`: the records of the slots `n * valuesPerBox` on, and nothing else |
| `p_<name>.free[<m>]` | one bit for each of the slots `m * 16384` on, set when the slot is deleted     |

- **A prefix for each tier.** `p_` is PackedList, `q_` is OrderedList and `b_` is BlobStorage, so a reader knows the layout from the name of a box. `p_<name>.meta` and `p_<name>[n]` are the names that StoreKit gives its packed lists today.
- **A caller escapes its own name.** A name that contains `.`, `[`, `]`, `$` or `{` is escaped as ARC-87 requires before the call.
- **A call on one slot names its boxes from the index.** `boxesOf` in `packed-list/layout` gives the header, the data box and the bitmap box of an index.

The header has fixed offsets and never grows:

| Field          | Bytes | Meaning                                              |
| -------------- | ----- | ---------------------------------------------------- |
| `version`      | 1     | layout version, 1                                    |
| `valueSize`    | 2     | bytes of a record, 1 to 4,096                        |
| `valuesPerBox` | 2     | records of a full data box, `maxBoxSize / valueSize` |
| `high`         | 8     | slots in use, the deleted ones included              |
| `holes`        | 8     | deleted slots below `high`                           |

- **Data boxes are dense.** Every data box but the last is full, so the box of an index is `index / valuesPerBox`. No length is kept for each box, and no call walks the boxes.
- **Deleted flags are beside the records.** In a bitmap box, slot `i` is bit `i % 16384`, most significant bit first. The box is as long as its last set bit needs and goes when no bit is set. A list without deleted slots is its header and its records, and a read of it looks at no bitmap box.
- **The metadata that grows is spread over boxes.** One bitmap box covers 16,384 slots in at most 2,048 bytes, so no box and no AVM value describes the whole list.

## Limits

- A record is 1 to 4,096 bytes, and a data box up to 32,768 bytes. A data box of 2,048 bytes or less takes one box reference; a larger one needs one for each 2,048 bytes.
- The number of data boxes has no limit in the format. The tests grow a list past the 2,032 data boxes that Superbox 2.x could hold.
- A deleted slot holds the deposit of its record until it is reused, trimmed or compacted. Its flag costs more than that when it is high in its range: see the costs below.
- A deleted run at the end can span more data boxes than one call can name. `trim` drops it in steps; `compact` fails and changes nothing.
- The contract compiles to AVM 11.

Two limits are those of an app call, not of the library:

- An ABI argument carries two length bytes of its own, so a call of the `PackedList` contract appends 4,094 bytes of records.
- A return value is a log, and the logs of one call hold 1,024 bytes. `get` of the contract returns a record of at most 1,018 bytes, and `compact` at most 63 moves. Read a longer record from its box with `readList`.

## What changed from Superbox 2.x

|                         | Superbox 2.x                                                        | PackedList                                               |
| ----------------------- | ------------------------------------------------------------------- | -------------------------------------------------------- |
| Records                 | fixed size, opaque, raw in data boxes                               | same                                                     |
| Create arguments        | name, box size, record size, schema                                 | same                                                     |
| Append                  | fills the last box, then new boxes                                  | same; never reuses a deleted slot                        |
| Tracking                | a length for each data box in one metadata value; a lookup walks it | fixed header; a lookup is arithmetic                     |
| Delete                  | splices the record out; every later record moves down one index     | flags the slot; nothing moves and the index stays dead   |
| Reclaiming space        | on every delete                                                     | only on request                                          |
| Indexes of live records | 0 to count − 1                                                      | 0 to `high` − 1, less the deleted slots                  |
| Size ceiling            | 2,032 data boxes                                                    | none in the format                                       |
| Box names               | `name_m`, `name_<n>`                                                | `p_<name>.meta`, `p_<name>[n]`, `p_<name>.free[m]`       |
| Function names          | `sbCreate`, `sbAppend`, `sbGetData`, `sbDeleteIndex`, ...           | `create`, `append`, `get`, `remove`, ...                 |
| Return values           | `sbAppend` and `sbDeleteIndex` return total bytes                   | `append` returns `high`; `remove` returns the live count |
| Removing a list         | `sbDeleteBox`, `sbDeleteSuperbox`                                   | `drop`, in steps                                         |
| New calls               | none                                                                | `set`, `isLive`, `count`, `insert`, `trim`, `compact`    |

A list that Superbox 2.x wrote is not readable. Its data boxes have the same content when it never had a delete, but its names and its metadata differ.

## Costs

Measured on LocalNet (node 5.1.1, consensus v43) through the `PackedList` contract. `npx vitest run test/bench.localnet.test.ts` repeats the measurement.

- **Opcodes** are what one call consumes, from a simulation with budget to spare. They include the opcodes of the contract around the library call.
- **Fee** is the least that pays for the call: 1,000 microAlgo for the transaction and for each 700 opcodes past the first.
- **Deposit** is what the call adds to the minimum balance of the app.

Opcodes of one call beside Superbox 2.x, on lists of 8-byte records in data boxes of 64 bytes:

| Data boxes | Append one record  | Read the first record | Read the last record | Delete the last record |
| ---------- | ------------------ | --------------------- | -------------------- | ---------------------- |
| 1          | 339 (Superbox 307) | 140 (184)             | 140 (184)            | 240 (226)              |
| 10         | 339 (307)          | 140 (184)             | 140 (427)            | 240 (469)              |
| 100        | 358 (325)          | 140 (184)             | 159 (2,875)          | 240 (2,917)            |

Opcodes of one call on lists of 100, 1,000 and 10,000 records of 2, 16 and 64 bytes, in data boxes of 2,048 bytes. The figures of the nine lists are within 40 opcodes of each other but for the reuse:

| Call                                   | Opcodes    | Boxes | Fee (microAlgo) | Deposit (microAlgo)             |
| -------------------------------------- | ---------- | ----- | --------------- | ------------------------------- |
| Append one record                      | 341 to 379 | 2     | 1,000           | 400 for each byte of the record |
| Read by index                          | 140 to 178 | 2     | 1,000           | 0                               |
| Overwrite                              | 149 to 187 | 2     | 1,000           | 0                               |
| Remove                                 | 240        | 2     | 1,000           | the bitmap box, see below       |
| Read by index, list with deleted slots | 205 to 243 | 3     | 1,000           | 0                               |
| Reuse of a deleted slot                | 624 to 870 | 3     | 1,000 to 2,000  | the bitmap box comes back       |

Deposit of a list at rest, for each record:

| Record size | Deposit (microAlgo) | Of which the record | Overhead |
| ----------- | ------------------- | ------------------- | -------- |
| 2 bytes     | 807                 | 800                 | 7        |
| 16 bytes    | 6,454               | 6,400               | 54       |
| 64 bytes    | 25,824              | 25,600              | 224      |

The overhead is the share of the record in the 2,500 microAlgo and the name of its data box.

### Comparison with OrderedList

The committed benchmark also loads the same 10,000 records into both OrderedList slot layouts. PackedList keeps the lowest deposit when callers do not need stable ids or an on-chain order index:

| Record size | PackedList | OrderedList fixed, 2-byte ids | OrderedList fixed, 4-byte ids | OrderedList variable, 2-byte ids | OrderedList variable, 4-byte ids |
| ----------- | ---------: | ----------------------------: | ----------------------------: | -------------------------------: | -------------------------------: |
| 8 bytes     |      3,227 |                         4,103 |                         4,917 |                            4,881 |                            5,695 |
| 16 bytes    |      6,454 |                         7,338 |                         8,153 |                            8,134 |                            8,949 |
| 32 bytes    |     12,910 |                        13,816 |                        14,630 |                           14,645 |                           15,459 |
| 64 bytes    |     25,824 |                        26,775 |                        27,590 |                           27,667 |                           28,481 |

All values are microAlgo per record. OrderedList pays for its ids and the order index; fixed slots remove the per-record length table but do not replace PackedList for append-mostly data.

### The deposit of a deleted slot

A deleted slot holds the deposit of its record, and its flag holds the deposit of a bitmap box that is as long as the highest deleted slot of its range needs:

| First deleted slot of a range | Bitmap box  | Deposit (microAlgo) |
| ----------------------------- | ----------- | ------------------- |
| slot 50                       | 7 bytes     | 11,300              |
| slot 500                      | 63 bytes    | 33,700              |
| slot 5,000                    | 626 bytes   | 258,900             |
| slot 16,383                   | 2,048 bytes | 827,700             |

The first three rows are measured, on a list named `bench`. The last is the largest bitmap box: 2,500 microAlgo and 400 for each of its 2,048 bytes and the 15 bytes of its name.

- The deposit is for the range, not for the slot: more deleted slots below the highest one of a range cost nothing more.
- It comes back when the highest deleted slot is reused, trimmed or compacted: the box shrinks to the next one, and goes with the last.
- For a list of small records this is far more than the records that the slots held. A caller that deletes often names the deleted slots in its next inserts, or compacts.
- Two layouts that would make it smaller are in the research notes.

### Compaction

Opcodes of one `compact` call that fills holes in the first data box, on lists of 16-byte records in data boxes of 2,048 bytes:

| Data boxes | 1 hole | 10 holes | 100 holes |
| ---------- | ------ | -------- | --------- |
| 1          | 812    | 6,716    | 31,961    |
| 10         | 812    | 6,716    | 65,753    |
| 100        | 831    | 6,906    | 67,653    |

- The cost follows the number of holes and not the size of the list: about 670 opcodes for a hole, in 3 to 4 boxes whatever the list holds.
- The list of one data box has 128 records, so filling 100 holes in it moves 28 records and trims the rest.
- Shifting the later records down instead would rewrite every data box after the hole: 99 boxes for one hole in the list of 100.
- 100 holes in the list of 100 data boxes cost a fee of 97,000 microAlgo. The contract returns 63 moves at most, so it takes them in two calls.

## Develop

```sh
npm install
npm run build       # compile the contract, generate and compile the client
npm run typecheck
npm run lint
npm test            # needs a LocalNet: algod on 4001, KMD on 4002
```

The tests are LocalNet tests in `test/*.localnet.test.ts`. After each call they read every box of the list, check the boxes against each other and compare them with a reference model. `test/bench.localnet.test.ts` prints the cost tables; its Superbox part deploys the ARC-56 file that `projects/superbox` has committed and is skipped when the file is not there.

Design notes and the options that were not built are in [`docs/storage-tiers-research.md`](../../docs/storage-tiers-research.md).
