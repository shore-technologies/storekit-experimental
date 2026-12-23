# Storage tiers: research notes

Notes behind the three storage tiers of this repository: PackedList (`projects/packedlist`), OrderedList (`projects/orderedlist`) and BlobStorage (`projects/blob`), and behind the list engine (`projects/listengine`), which holds the fixed-size layouts of the tiers on one box format. They record what was measured, what was found while building, and the options that were weighed and not built.

All measurements are on LocalNet (node 5.1.1, consensus v43). The `test/bench.localnet.test.ts` of each project repeats them.

## The tiers

| Tier | For | Overhead for each record | Limit of the format |
|---|---|---|---|
| Raw (one box, not built here) | one value of up to 32 KiB | one box | 32,768 bytes |
| PackedList | fixed-size records, append-mostly | 7 to 224 microAlgo | none: box numbers end only with the 64 bytes of a box name |
| OrderedList, fixed slots | fixed-size records that shift or reorder | one bitmap bit plus the id; measured below | 65,536 records with 2-byte ids; otherwise the shared directory limit |
| OrderedList, variable slots | variable-size records that shift, reorder or resize | 2-byte table entry plus the id | 65,536 records with 2-byte ids; otherwise the shared directory limit |
| BlobStorage | one byte string larger than a box | 0.05% to 0.8% | none: a 64-bit length |
| List engine, dense list | fixed-size records side by side, the shape of Superbox | 9 to 79 microAlgo more than PackedList, measured below | 65,535 pages in the life of a list; 4,294,967,295 items |
| List engine, slot list | fixed-size records with stable ids, the shape of PackedList | 61 to 137 microAlgo more than PackedList | 4,294,967,295 slots |
| List engine, ordered list | fixed-size records that shift or reorder, the shape of OrderedList's fixed slots | 5 to 11 microAlgo less than OrderedList's fixed slots | 65,536 records with 2-byte ids; the limits of the dense list for its index |
| List engine, blob | one byte string larger than a box | 1.0% in pages of 2,048 bytes: 4.31 Algo for 1 MiB, against 3.49 in BlobStorage | the limits of the dense list |

The four rows of the list engine are one library and one box format. The limits of the engine are read from its code and were not reached in a test. It has no call that reads, and its calls are told the place: see "The list engine beside the tiers".

For comparison, Superbox 2.x holds 2,032 data boxes: 4.0 MiB in boxes of 2,048 bytes, and 63.5 MiB in boxes of 32,768 bytes that `sbGetData` cannot read on chain. Every call loads the metadata as one value of at most 4,096 bytes, and the metadata has 2 bytes for each data box that the list ever had. This limit is read from the code of Superbox; no list was filled to it.

## Measured costs

### PackedList beside Superbox 2.x

Opcodes of one call on lists of 8-byte records in data boxes of 64 bytes, 8 records to a box, where the last box has room for one more. Superbox 2.x is deployed from the ARC-56 file that `projects/superbox` has committed, unchanged.

| Data boxes | | Append one record | Read the first record | Read the last record | Delete the last record |
|---|---|---|---|---|---|
| 1 | Superbox 2.x | 307 | 184 | 184 | 226 |
| 1 | PackedList | 339 | 140 | 140 | 240 |
| 10 | Superbox 2.x | 307 | 184 | 427 | 469 |
| 10 | PackedList | 339 | 140 | 140 | 240 |
| 100 | Superbox 2.x | 325 | 184 | 2,875 | 2,917 |
| 100 | PackedList | 358 | 140 | 159 | 240 |

- Superbox 2.x walks the lengths of the data boxes before the record: 27 opcodes for each. It buys no opcode budget, so the last record of a list of more than 20 data boxes needs other app calls in its group.
- In PackedList the only thing that a higher index costs is a digit more in the number of the data box.
- A PackedList append costs about 30 opcodes more than a Superbox append. Its contract reads the header to size the opcode budget; the Superbox contract buys none.

The same record set on a dense list of the list engine, in pages of 8 records. The engine has no read call, so it has an overwrite in place of a read:

| Pages | Append one record | Overwrite the first record | Overwrite the last record | Remove the last record |
|---|---|---|---|---|
| 1 | 347 | 311 | 311 | 334 |
| 10 | 347 | 311 | 311 | 334 |
| 100 | 366 | 311 | 330 | 353 |

- The caller names the page, so no call walks the directory. The 19 opcodes more at 100 pages are a digit more in the name of the page box.
- The figures are not those of a call by index: what the client spends to find the page is not in them.

### PackedList compaction

Opcodes of one `compact` call that fills holes in the first data box, on lists of 16-byte records in data boxes of 2,048 bytes:

| Data boxes | 1 hole | 10 holes | 100 holes |
|---|---|---|---|
| 1 | 812 | 6,716 | 31,961 |
| 10 | 812 | 6,716 | 65,753 |
| 100 | 831 | 6,906 | 67,653 |

The cost follows the number of holes: about 670 opcodes for each, in 3 to 4 boxes, whatever the size of the list. The list of one data box has 128 records, so 100 holes in it are 28 moves and a trim.

### Deposit for each record

Deposit in microAlgo for each record in lists of 10,000 records. PackedList uses 2,048-byte data boxes.

| Record size | PackedList | Fixed, 2-byte ids | Fixed, 4-byte ids | Variable, 2-byte ids | Variable, 4-byte ids |
|---|---:|---:|---:|---:|---:|
| 8 bytes | 3,227 | 4,103 | 4,917 | 4,881 | 5,695 |
| 16 bytes | 6,454 | 7,338 | 8,153 | 8,134 | 8,949 |
| 32 bytes | 12,910 | 13,816 | 14,630 | 14,645 | 15,459 |
| 64 bytes | 25,824 | 26,775 | 27,590 | 27,667 | 28,481 |

Fixed slots save about 780 to 890 microAlgo per record against variable slots. PackedList remains cheaper because it stores neither a stable id nor an order index.

### OrderedList

At 16 bytes with 4-byte ids, a read by id costs 267 opcodes with fixed slots and 294 with variable slots. A one-record append costs 977 and 1,013 opcodes respectively; a 100-record middle insert costs 2,697 fixed and 16,422 variable. Removing 100 records costs 17,721 fixed and 11,761 variable, since the fixed mode clears each live bit. Both layouts share the same order index and position-read costs.

Loading 10,000 16-byte records costs 140,062 opcodes for fixed slots with 2-byte ids, 167,312 with 4-byte ids, and about 1.55 million for variable slots. The committed benchmarks in `projects/orderedlist` and `projects/packedlist` measure the four record sizes and both id widths.

### BlobStorage

An upload of 1 MiB in 66 calls of 16,000 bytes:

| | Chunks of 2,048 bytes | Chunks of 32,768 bytes |
|---|---|---|
| Boxes | 512 | 32 |
| Transactions in a call | 2 | 5 |
| Fees of the upload | 0.356 Algo | 0.422 Algo |
| Deposit beyond the bytes | 3.49 Algo | 0.20 Algo |
| Read of 1,000 bytes across a boundary | 3 box references, 1 transaction | 33 box references, 5 transactions |

Large chunks save deposit and cost references: box I/O is paid for by the size of the boxes that a group touches.

### The list engine beside the tiers

Measured with `projects/listengine/test/bench.localnet.test.ts` on lists of 10,000 records of 8, 16, 32 and 64 bytes and a blob of 1 MiB, through the `ListEngine` contract (2,402 bytes of approval program, 6 methods, AVM 11). The engine lists are loaded by its builder, which fills a page with 1,900 bytes.

Deposit in microAlgo for each record in lists of 10,000 records:

| Record size | Engine, dense list | Engine, slot list | PackedList | Engine, ordered, 2-byte ids | Fixed, 2-byte ids | Engine, ordered, 4-byte ids | Fixed, 4-byte ids |
|---|---:|---:|---:|---:|---:|---:|---:|
| 8 bytes | 3,236 | 3,288 | 3,227 | 4,097 | 4,103 | 4,906 | 4,917 |
| 16 bytes | 6,472 | 6,524 | 6,454 | 7,333 | 7,338 | 8,142 | 8,153 |
| 32 bytes | 12,947 | 13,001 | 12,910 | 13,810 | 13,816 | 14,619 | 14,630 |
| 64 bytes | 25,903 | 25,961 | 25,824 | 26,770 | 26,775 | 27,579 | 27,590 |

Opcodes of one edit on 10,000 records of 16 bytes, and of the load:

| Edit | PackedList | Fixed, 4-byte ids | Engine, slot list | Engine, ordered, 4-byte ids |
|---|---:|---:|---:|---:|
| append one | 360 | 977 | 463 | 658 |
| overwrite one | 168 | 281 | 191 | 191 |
| remove one | 240 | 1,571 | 395 | 591 |
| insert 100 in the middle | – | 2,697 | – | 6,045 in 3 calls |
| remove 100 in the middle | – | 17,721 | 6,793 | 6,989 |
| move 100 to the head | – | 1,361 | – | 637 |
| read by index or by id | 159 | 267 | no call | no call |
| load 10,000 records | 21,752 | 167,312 | 457,812 | 479,278 |

A blob of 1 MiB:

| | Engine, pages of 2,048 bytes | BlobStorage, chunks of 2,048 bytes |
|---|---:|---:|
| Boxes of bytes | 512 | 512 |
| Calls of the upload | 512 | 66 |
| Fees of the upload | 0.514 Algo | 0.356 Algo |
| Deposit beyond the bytes | 4.31 Algo | 3.49 Algo |

- **Deposit** is within 137 microAlgo for a record of the separate libraries.
- **A single edit on slots** costs 23 to 155 opcodes more than in PackedList and less than in the fixed slots of OrderedList.
- **A load into slots** costs 46 to 48 opcodes for a record, because the engine checks and sets the bit of every slot on its own. The loads paid 802,000 microAlgo in fees for the slot list and 843,000 for the ordered list with 4-byte ids; the least fees of PackedList and of the fixed slots are 40,000 and 260,000.
- **Not comparable with the other columns:**
    - The engine has no read call.
    - The engine is told the place, and the other libraries find it on chain. What the client spends to find it is not measured.
    - The engine's fees are what was paid; the benchmarks of the other libraries report the least fee. The engine buys budget for the worst case of a step, so it pays more than its own least fee: 737,000 microAlgo is the least fee of the slot-list load that paid 802,000.
    - "Move 100 to the head" is one call inside one page in the engine and a run by position in OrderedList.

The size figures of StoreKit's Crate, the budget defect that this benchmark found, and the open points are in [`ANALYSIS.md`](../ANALYSIS.md), under "Findings: the shared engine".

## What the build found

Facts that were not in the plan, or that the plan had wrong. They are seen on LocalNet unless the item says otherwise.

- **Family box access is needed to read, not only to write.** With the flag of the owner off, `app_box_len` from the janitor fails with "family app N may not read box of M". From an app of another creator it fails with "foreign app N may not read box of M", whatever the flag.
- **A return value is a log, and the logs of a call hold 1,024 bytes.** A contract method returns at most 1,018 bytes. So `get` of the test contracts cannot return a long record, `insert` of OrderedList returns at most 254 ids of 4 bytes, and `compact` of PackedList at most 63 moves. The library functions have no such limit.
- **An ABI argument is at most 4,094 bytes of data**, because it carries two length bytes and an argument is at most 4,096 bytes. A call may carry 16,384 bytes of arguments in all by the consensus parameters; the largest call here carries 16,018.
- **`ensureBudget` buys only what a call lacks.** A method that works in small steps and tops up before each pays for what it uses and for one step of the worst case. A method that asks once for the worst case of the whole call pays for all of it. The test contracts take `remove`, `drop`, `insert` into deleted slots, `trim` and `compact` in steps for this reason.
- **Looking for a box that is not there takes a box reference.** This is a rule of the AVM and is not tested here on its own. `drop` of OrderedList and `trim_slots` count a missing slot box as one of the boxes of the call because of it.
- **The composer of `@algosdk/transaction-composer` allows for 100 top-ups** when it works out the fee of a group. A call that buys more pays a set fee.
- **A simulation reports the box references that a call needs**, with the extra ones for boxes over 2,048 bytes. The benchmarks read them from there.

## The deposit of a deleted slot in PackedList

A bitmap box is as long as the highest deleted slot of its range needs, so one deleted slot high in a range of 16,384 slots holds the deposit of the zero bytes before its bit:

| First deleted slot of a range | Bitmap box | Deposit (microAlgo) |
|---|---|---|
| slot 50 | 7 bytes | 11,300 |
| slot 500 | 63 bytes | 33,700 |
| slot 5,000 | 626 bytes | 258,900 |
| slot 16,383 | 2,048 bytes | 827,700 |

For a list of 2-byte records, one hole at slot 5,000 holds 324 times the deposit of the record that was there. The deposit comes back when the hole is reused, trimmed or compacted, and more holes below it cost nothing more. The plan allowed for "at most one 2,048-byte bitmap box per 16,384 slots"; the figures show how soon a sparse list gets there.

Two layouts would make it smaller. Neither is built:

- **A start offset in the bitmap box.** The box would hold a 2-byte index of its first byte and then the bytes from the first set bit to the last. One hole would cost about 9,700 microAlgo wherever it is. A delete below the first set bit grows the box at the front with `box_splice`, and a reuse of the first one trims it there.
- **Smaller ranges.** With 1,024 slots to a bitmap box, the largest is 128 bytes and one hole costs at most 59,700 microAlgo. A list with holes everywhere pays 15% more, for 16 times the boxes.

Both keep the properties that matter: no bitmap box in a list without deleted slots, and data boxes of pure records.

## Built choice and options not built

### Fixed-size slots as built

`ordered-list/fixed` is a second entry point with the same order index and stable ids as the variable layout. A slot box starts with one occupancy bit per slot and then raw records of the create-time record size (1–2,047 bytes). It has no length table or spill boxes; `set` cannot change the length.

- The benchmark measures 780–890 microAlgo less per record than variable slots, and substantially fewer load opcodes for fixed records.
- A 2-byte id costs about 800 microAlgo per record; a 4-byte id costs about 1,600. PackedList still has the lowest deposit when the caller does not need OrderedList's order index and stable ids.
- Removing one record clears a bit and moves no bytes. Removing 100 records is currently more expensive than the variable layout because each bit is cleared in bounded batches.
- `freeIds(state, n)` reports reusable ids to pass in `reuse`. A deleted slot below a live slot keeps its bytes until reused; slots at the end of a box are released during remove.
- `trim_slots` and `compact_order` work on both layouts. `unspill` rejects fixed-size lists.

### Fixed-size slot variants not built

- **A runtime mode in one library.** A host would link both slot stores and every call would branch on the header; the separate entry point keeps each linked host smaller. This still holds for the variable and the fixed slots of OrderedList. For the fixed-size layouts, one library is now built in another way: see "One library for the fixed-size layouts".
- **A free list threaded through free slots.** It would remove the need for the client to name reusable ids but adds a second structure that must agree with the occupancy bitmap.
- **Compacting interior holes.** Moving a record would change its stable id, contrary to the OrderedList contract; PackedList has opt-in compaction when indexes may change.
- **A separate `r_` prefix.** The layout byte in `q_<name>.meta` already distinguishes it, and readers need that header for the record size.

### PackedList

- **An order key in front of each record.** It restores order off chain and costs as much as the index of OrderedList: a 4-byte key makes a 2-byte record 6 bytes. The index is left to the caller, so the library reads no record.
- **Shifting the later records down to close a gap.** It keeps order and rewrites every data box after the gap, so its cost grows with the list. Filling the gap from the end costs about 670 opcodes whatever the list holds.
- **A flag byte in each record, or a bitmap at the front of each data box.** Both cost bytes on every record for ever, and data boxes stop being pure records that another contract can decode.
- **Lengths of the data boxes spread over several metadata boxes.** This also lifts the limit of 2,032 boxes and keeps the order-preserving delete of Superbox. A lookup still walks the lengths at 27 opcodes for each box, and every call names one more box. Dense data boxes need no lengths.
- **Lengths of the data boxes in one raw metadata box.** It could list 16,368 boxes, but walking them would take 442,000 opcodes, and a group has 190,400.

### Order keys

Each record would carry a fractional order key. A move rewrites one key, and concurrent edits merge without conflict.

- It was not chosen because a contract could not read the record at a position without a sort.
- The door stays open: slots and stable ids do not depend on how order is stored, so a layer of order keys could replace the order index or sit beside it.

### Variable-size layouts that were rejected

- **A forwarding stub.** A record that outgrows its slot box moves, and its old slot keeps a pointer. The second box is then named by data inside the first, so a client cannot name it without a read.
- **A pointer to a heap.** A fixed slot points into a heap of bytes. Every read needs the pointer, every resize leaves dead bytes, and the heap needs a compactor that rewrites pointers.
- **The spill box that was built** is named after the id of its record: `q_<name>.spill[<id>]`. No pointer is stored, a client names it from the id, and a slot box never holds dead bytes because a resize splices them out.

### One library for the fixed-size layouts

Built: the list engine in `projects/listengine`. The sizes in this section are StoreKit's, measured on its Crate contract; the engine and its host contract here are measured in "The list engine beside the tiers".

- **The four libraries side by side in one contract.** StoreKit built it: 10,353 bytes of approval program, 5 extra pages and 21 list methods. That is too large for a check of the bytecode on chain, because an AVM value holds at most 4,096 bytes. Given up.
- **Sharing the small helpers of the four libraries.** It saved 26 bytes: 10,327. The libraries have little code in common.
- **One engine on two primitives,** a paged sequence and a slot store, with the layouts as choices of an item width and a record size. Built: 3,320 bytes and 6 list methods in Crate, and 2,402 bytes for the host contract here. Every structural check stays on chain; the search for a place and the page policy moved to the client.
- **Generic box calls with no structural check (`box_ops`).** A prototype measured 1,253 bytes. Rejected, because it gives up validation on chain.

## Larger ordered lists

The page directory of an OrderedList is the one piece of metadata in the three tiers that sits in a single box, and a call by position walks it.

- **Measured:** 27 opcodes for each page on the way to a position; 54 for a move, which walks twice.
- **One group:** 190,400 opcodes. Extrapolated from the list of 261 pages, a move stops fitting at 3,488 pages and the other calls by position at about 6,900. With 4-byte ids and pages filled to 75% that is 1.3 million records for a move. No list of that size was built.
- **The header box:** 4 bytes for each page. It passes one box reference at about 500 pages (192,000 records), and reaches the largest box at about 8,180 pages, which no call by position can walk.
- **The size that the layout is meant for** is 500 pages. A call by position then costs about 14,500 opcodes, 0.021 Algo, and a move twice that.

Spreading the directory over directory boxes, with the number of records of each in the header, would make a walk two short ones: over the directory boxes, then inside one. A list of 3,488 pages in directory boxes of 64 pages would walk about 120 entries in place of 3,488. The price is one more box reference in every call by position, on small lists too, so it pays off only for lists well past 500 pages. Calls by id are not affected either way.

## Adoption in StoreKit

None of this is done; it is what `storekit-reloaded` would change if it imported the three packages. StoreKit went another way since: its `Crate` holds the four fixed-size layouts through the list engine, which `projects/listengine` copies. The list below is kept as the record of the import that was weighed.

- `Crate` would import the three packages in place of its vendored copy of Superbox, and gain list methods over `ordered-list` and blob methods over `blob`. The budgets of the test contracts here are a starting point.
- `Crate` would pass the bare path, because each library puts its own prefix in front, and `vendor-superbox.mjs` would go.
- `list_set` would call `set` and `list_drop` would call `drop` of `packed-list`. `list_delete` would call `remove`, which flags the slot in place of moving the later records down, and the term for each data box in `budgetFor` would go.
- For packed lists, `planList` would keep the index of the array inside each record and sort on read. An insert would reuse a deleted slot or append, and a reorder would rewrite index fields.
- For ordered lists, `planList` and `diffRecords` in `packages/objects/src/packed.ts` would emit insert, remove and move runs in place of one `list_set` for each shifted record, and would name the touched boxes with `touched`.
- `classifyBoxName` would know the prefixes `q_` and `b_`, and the segment `.free[m]` of `p_`.
- A Superbox 2.x list that never had a delete should have data boxes with the content that PackedList expects, so only its names and its metadata would differ. This is read from the code and not tested. A list that had deletes is appended again.
- Two stale items found there, unrelated to this work: the comment on `LIST_BOX_SIZE` in `crate.algo.ts` says that two references cover a box of 2,048 bytes (one does since consensus v41), and `MAX_ABI_SIZE = 2048n` in `packages/objects/src/constants.ts` is older than the argument limit of v42.
