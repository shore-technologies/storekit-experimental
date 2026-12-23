# Analysis: packing and mutation in box storage

This file collects the findings of the work in this repository in one place. The detail behind each is in the README of the project it concerns and in [`docs/storage-tiers-research.md`](docs/storage-tiers-research.md).

## The question and the answer

**Question:** Superbox packs records densely but cannot insert, reorder or compact. Can one layout keep the packing and make mutations cheap?

**Answer:** no single layout does both, so the work is split into three tiers, each built and tested here.

- Order has to be stored somewhere. An index of ids, or a key in each record, costs 4 to 7 bytes for a record either way. A layout with no overhead for a record cannot also keep an order that is cheap to change.
- The limits of Superbox 2.x all come from one choice: a delete that keeps order. It leaves data boxes of different lengths, so the metadata holds a length for each box and every lookup walks them.
- Dropping that choice gives PackedList: no size ceiling and a lookup that costs the same anywhere.
- Paying for the index gives OrderedList: an insert or a move edits ids and leaves the records where they are. Fixed slots keep that order index but skip the per-record length table.
- The fixed-size layouts have the same two parts, a paged sequence and a slot store. The list engine builds them on one box format, behind six calls: see "Findings: the shared engine".

| Data | Tier | Project |
|---|---|---|
| One value of up to 32 KiB | one box (ARC-87 store, not built here) | none |
| Fixed-size records, mostly appended | PackedList | [`projects/packedlist`](projects/packedlist) |
| Fixed-size records that shift or reorder | OrderedList, fixed slots | [`projects/orderedlist`](projects/orderedlist) |
| Variable-size records that shift, reorder or resize | OrderedList, variable slots | [`projects/orderedlist`](projects/orderedlist) |
| One byte string larger than a box | BlobStorage | [`projects/blob`](projects/blob) |
| Any of the fixed-size layouts above, in one library and one format | list engine | [`projects/listengine`](projects/listengine) |

All measurements are on LocalNet (node 5.1.1, consensus v43), through the test contract of each project. `test/bench.localnet.test.ts` in each project repeats them.

## Findings: PackedList

PackedList is the Superbox layout with dense data boxes, a fixed header and deleted flags in side bitmap boxes.

- **A read costs the same anywhere in the list.** Superbox 2.x spends 27 opcodes on every data box before the record.

    | Data boxes | Read the last record, Superbox 2.x | Read the last record, PackedList |
    |---|---|---|
    | 1 | 184 | 140 |
    | 10 | 427 | 140 |
    | 100 | 2,875 | 159 |

- **The size ceiling is gone.** Superbox 2.x holds 2,032 data boxes: 4.0 MiB in boxes of 2,048 bytes, 63.5 MiB in boxes of 32,768 bytes. The tests grow a PackedList past 2,032 data boxes.
- **The overhead at rest is 7 to 224 microAlgo for a record**, for records of 2 to 64 bytes. It is the share of the record in the deposit of its data box.
- **A delete costs 240 opcodes and moves nothing.** In Superbox 2.x a delete of the last record of 100 data boxes costs 2,917.
- **Compaction follows the number of holes, not the size of the list:** about 670 opcodes for a hole.

    | Data boxes | 1 hole | 10 holes | 100 holes |
    |---|---|---|---|
    | 1 | 812 | 6,716 | 31,961 |
    | 10 | 812 | 6,716 | 65,753 |
    | 100 | 831 | 6,906 | 67,653 |

- **Nothing is reclaimed unless the caller asks.** `insert` reuses named deleted slots, `trim` drops deleted slots at the end, and `compact` fills holes from the end. Only `compact` changes the index of a live record, and it returns each move.
- **An append costs about 30 opcodes more than in Superbox 2.x** (339 against 307). The contract reads the header to size its opcode budget.

## Findings: OrderedList

OrderedList stores stable ids in slots and keeps order in a separate paged index. The variable and fixed slot stores share the index, `move`, and janitor.

- **Reads by id cost 267 opcodes in the fixed layout and 294 in the variable layout** for 16-byte records with 4-byte ids, in two boxes. These costs do not grow with list length.
- **A one-record append costs 977 fixed and 1,013 variable opcodes.** A 100-record middle insert costs 2,697 fixed against 16,422 variable, because the fixed layout does not parse a length per record.
- **Run deletion has a different tradeoff.** At 16 bytes, removing one record costs 1,571 fixed and 1,617 variable; removing 100 costs 17,721 fixed and 11,761 variable, because fixed mode clears each occupancy bit in bounded batches.
- **A 100-record move writes no slot box** and costs about 1,360 opcodes in either layout in this comparison.
- **Fixed slots save about 780 to 890 microAlgo per record against variable slots.** A 2-byte id costs about 800 microAlgo per record, and a 4-byte id about 1,600.

Deposit in microAlgo per record for 10,000 records:

| Record size | PackedList | Fixed, 2-byte ids | Fixed, 4-byte ids | Variable, 2-byte ids | Variable, 4-byte ids |
|---|---:|---:|---:|---:|---:|
| 8 bytes | 3,227 | 4,103 | 4,917 | 4,881 | 5,695 |
| 16 bytes | 6,454 | 7,338 | 8,153 | 8,134 | 8,949 |
| 32 bytes | 12,910 | 13,816 | 14,630 | 14,645 | 15,459 |
| 64 bytes | 25,824 | 26,775 | 27,590 | 27,667 | 28,481 |

- **A client can name fixed-slot boxes by id alone.** Variable-size records that outgrow their box use the predictable `q_<name>.spill[<id>]`; clients do not read a pointer first.
- **Variable slot boxes hold no dead bytes.** Resize and remove splice bytes out and update following offsets. Fixed slots keep the bytes of a free slot below the highest live slot until reuse.
- **The janitor works from a separate app** in steps and handles the order index and both slot layouts. `unspill` is only for variable-size lists.

## Findings: BlobStorage

An upload of 1 MiB in 66 calls of 16,000 bytes:

| | Chunks of 2,048 bytes | Chunks of 32,768 bytes |
|---|---|---|
| Boxes | 512 | 32 |
| Fees of the upload | 0.356 Algo | 0.422 Algo |
| Deposit beyond the bytes | 3.49 Algo | 0.20 Algo |
| Read of 1,000 bytes across a boundary | 3 box references, 1 transaction | 33 box references, 5 transactions |

- **Large chunks save deposit and cost box references.** Box I/O is paid for by the size of every box that a group touches, not by the bytes read.
- **Chunks of 2,048 bytes or less suit a blob that contracts read**; chunks of 32,768 bytes suit a blob that is read off chain.

## Findings: the shared engine

The list engine (`projects/listengine`) is one library for the layouts of Superbox, PackedList, the fixed slots of OrderedList and BlobStorage. It is the engine of StoreKit's Crate contract: `src/index.algo.ts` is StoreKit's `packages/contracts/src/list/engine.algo.ts` at commit `c7a40a3`, the same below its header comment. The host contract `ListEngine`, the tests and the benchmark are of this repository.

- **Four libraries, two primitives.** StoreKit put the four libraries into one contract, Crate. They have little code in common: sharing the small helpers that they duplicate saved 26 bytes. They do have the same two parts, and the engine is built on those:
    - a paged sequence: items of `w` bytes in page boxes `<stem>[id]`, with the page directory at the end of the meta box `<stem>.meta`;
    - a slot store: records of `r` bytes in boxes `<stem>.slots[n]`, each led by a bitmap of its live slots.

    | Layout | `w` | `r` | Has the shape of |
    |---|---|---|---|
    | blob | 1 | 0 | BlobStorage |
    | dense list | record size | 0 | Superbox 2.x |
    | slot list | 0 | record size | PackedList |
    | ordered list | id width, 1 to 4 bytes | record size | OrderedList, fixed slots |

- **Program size.** The Crate figures are StoreKit's, measured there on the whole Crate contract, which holds more than its lists. `ListEngine` holds the six calls and nothing else.

    | Program | Approval bytes | List methods | Measured |
    |---|---:|---:|---|
    | Crate with the four libraries | 10,353 | 21 | in StoreKit |
    | Crate with the four libraries and their small helpers shared | 10,327 | not given | in StoreKit |
    | Crate on the engine, with the budget fix below | 3,320 | 6 | in StoreKit |
    | A `box_ops` prototype: generic box calls with no structural check | 1,253 | not given | in a StoreKit prototype; rejected |
    | `ListEngine`, the host contract here | 2,402 | 6 | here, by the benchmark |

    - Crate with the four libraries took 5 extra pages. That is too large for a check of the bytecode on chain, because an AVM value holds at most 4,096 bytes. On the engine it was 3,302 bytes and 1 extra page before the budget fix.
    - `ListEngine` takes 1 extra page, has a clear program of 4 bytes and compiles to AVM 11. The host of the fixed slots of OrderedList alone is 5,900 bytes.
    - The `box_ops` variant was rejected because it gives up validation on chain.

- **What is enforced on chain.** Every call checks that the list exists and is not being dropped; that the bytes are whole items and that a record comes with every slot id; that the place is in the directory and inside its page, and that the page stays within 2,048 bytes; that an allocated slot id is free and is a freed id or the next unused one; and that a freed or overwritten slot is live. So no call leaves a page whose size differs from the directory, a count that differs from the pages, a slot that is allocated or freed twice, or an ordered list in which an id has no record or a record no id. The tests hold the contract to a model call for call: the same boxes, the same minimum balance and the same error code after every call, taken or rejected.
- **What moved to the client.** The contract never searches. The caller names the page, the offset and the slot id, and decides how full a page is kept, when pages split and merge, which free id is used next, and how an edit is cut into calls. `EngineBuilder` in `clients/layout.ts` is one such policy. A call names a place and not a record: if another call changes the list first, the place may hold another record, and the contract does not see that.
- **There is no call that reads.** A record is read from its box, off chain or by the contract that owns the list.

### What the engine costs beside the separate libraries

Measured in `projects/listengine` on lists of 10,000 records of 8, 16, 32 and 64 bytes and a blob of 1 MiB. The columns of PackedList, OrderedList and BlobStorage are the figures of their own benchmarks, run again on the same LocalNet for this comparison.

Deposit in microAlgo per record for 10,000 records:

| Record size | Engine, dense list | Engine, slot list | PackedList | Engine, ordered, 2-byte ids | OrderedList fixed, 2-byte ids | Engine, ordered, 4-byte ids | OrderedList fixed, 4-byte ids |
|---|---:|---:|---:|---:|---:|---:|---:|
| 8 bytes | 3,236 | 3,288 | 3,227 | 4,097 | 4,103 | 4,906 | 4,917 |
| 16 bytes | 6,472 | 6,524 | 6,454 | 7,333 | 7,338 | 8,142 | 8,153 |
| 32 bytes | 12,947 | 13,001 | 12,910 | 13,810 | 13,816 | 14,619 | 14,630 |
| 64 bytes | 25,903 | 25,961 | 25,824 | 26,770 | 26,775 | 27,579 | 27,590 |

- **Deposit is within 137 microAlgo of the separate libraries.** A dense list costs 9 to 79 microAlgo per record more than PackedList and a slot list 61 to 137 more; an ordered list costs 5 to 11 less than the fixed slots of OrderedList.
- The engine lists are loaded by `EngineBuilder`, which fills a page with 1,900 bytes. A dense list loaded by hand with pages of 2,048 bytes costs 3,234, 6,467, 12,935 and 25,874.
- Superbox 2.x has no column: its deposit was not measured at these sizes.

Opcodes of one edit on 10,000 records of 16 bytes:

| Edit | PackedList | OrderedList fixed, 4-byte ids | Engine, slot list | Engine, ordered, 4-byte ids |
|---|---:|---:|---:|---:|
| append one | 360 | 977 | 463 | 658 |
| overwrite one | 168 | 281 | 191 | 191 |
| remove one | 240 | 1,571 | 395 | 591 |
| insert 100 in the middle | – | 2,697 | – | 6,045 in 3 calls |
| remove 100 in the middle | – | 17,721 | 6,793 | 6,989 |
| move 100 to the head | – | 1,361 | – | 637 |
| read by index or by id | 159 | 267 | no call | no call |

The load of 10,000 records of 16 bytes:

| | Calls | Opcodes | Least fee, microAlgo | Fees paid, microAlgo |
|---|---:|---:|---:|---:|
| Engine, dense list | 85 | 38,210 | 85,000 | 85,000 |
| Engine, slot list | 106 | 457,812 | 737,000 | 802,000 |
| Engine, ordered, 2-byte ids | 105 | 476,742 | 762,000 | 779,000 |
| Engine, ordered, 4-byte ids | 106 | 479,278 | 738,000 | 843,000 |
| PackedList | 40 | 21,752 | 40,000 | not measured |
| OrderedList fixed, 2-byte ids | 40 | 140,062 | 223,000 | not measured |
| OrderedList fixed, 4-byte ids | 40 | 167,312 | 260,000 | not measured |

A blob of 1 MiB, in engine pages of 2,048 bytes against BlobStorage chunks of 2,048 bytes: 512 calls against 66, fees of 0.514 Algo against 0.356, and a deposit beyond the bytes of 4.31 Algo against 3.49.

- **A single edit on slots costs about the same or less.** One record is 23 to 155 opcodes more than in PackedList and 90 to 980 less than in the fixed slots of OrderedList. A removal of 100 is 6,989 opcodes against 17,721.
- **A load into slots costs more.** The engine checks and sets the bit of every slot on its own: 46 to 48 opcodes for a record, 2.9 to 3.4 times the opcodes of the fixed slots of OrderedList and 21 times those of PackedList.
- **An insert of 100 in the middle of an ordered list costs more:** 6,045 opcodes in 3 calls against 2,697.
- **A call costs the same at any length of the list.** On dense lists of 8-byte records in pages of 8, an append costs 347 opcodes at 1 and at 10 pages and 366 at 100; the 19 more are a digit more in the name of the page box.
- **A blob costs more calls.** An engine call fills one page; BlobStorage writes 16,000 bytes in a call. The engine holds 0.82 Algo more deposit for 1 MiB: its directory has an entry for each of the 512 pages.

What is not comparable with the columns of the separate libraries:

- **The engine has no read call**, so the read rows have no engine figure.
- **The engine is told the place; the separate libraries find it on chain.** What a client spends to find the page and the offset is not in the engine's figures. "Move 100 to the head" is one call inside one page in the engine and a run by position in OrderedList.
- **Fees paid against least fee.** The benchmarks of the separate libraries report the least fee only. The engine buys budget for the worst case of a step, so it often pays more than its least fee: 2,000 microAlgo against 1,000 for an append to an ordered list.
- **Page size.** The engine lists hold pages of 1,900 bytes as the builder leaves them, PackedList data boxes of 2,048.

### The opcode budget defect

The engine buys opcodes at checks along a call (`ensureBudget`). A check guarantees a budget, and the code up to the next check spends some of it.

- **What it was.** Three checks asked for less than the code after them can spend. A call then failed with "dynamic cost budget exceeded" for some standings of the budget and passed for others, whatever fee it paid. Nothing changed on chain when it failed.
- **How it was found.** By the benchmark of this port on lists of 10,000 records: three plans could not be built, the removal of 100 records of 64 bytes in the slot list and in both ordered lists. Calls built one at a time on those lists, for a removal of 100 at each of the records 5,000 to 5,039, were rejected in 11 of 80 cases on the slot list and 15 of 86 on the ordered list with 2-byte ids. The smallest case found is a slot list of 62 records of 64 bytes: of the calls that free the slots from `k` to the end, those for `k` = 6 and 16 were rejected.
- **How it was confirmed.** On StoreKit's Crate, from execution traces. The same two values of `k` were rejected there. The three causes, as StoreKit measured them:
    1. The check inside the loop that cuts free slots from the end of a box asked for 60 opcodes. The code from the last pass of that loop to the check of the next run spends 99 to 137, and up to 77 to the end of the call.
    2. `drop` as the last call of a group took 9 opcodes to return its value after a last check that guaranteed 7.
    3. The name of a box takes 19 opcodes more for each further digit of its number. The checks of a run and of a drop were measured with short numbers and fell short at seven digits or more.
- **The fix,** made in StoreKit and copied here: the checks ask for named amounts (`BUDGET_*` in `src/index.algo.ts`), each run of slots has a check before the name of its box is built, and the host contract leaves 20 opcodes for its own return.
- **After the fix, here.** `test/budget.localnet.test.ts` simulated 165 plans with execution traces and compared, for every stretch between two checks, what the earlier check guarantees with what the stretch spends. None was rejected, and the smallest margin at the longest box numbers is 18 opcodes, in the return of a call. All 62 calls of the small case are taken on chain, with the boxes and the minimum balance of the model after each. The benchmark builds every plan and no longer accepts one that cannot be built.
- **After the fix, in StoreKit** (StoreKit's figures): 1,041 simulated plans in a sweep and 100 plans on lists of 10,000 records of 64 bytes, none rejected; a margin of 18 opcodes for the return of a call, which needs 9 and gets 27, and 36 or more for every other stretch. A save of 1,000 records of 48 bytes buys one inner transaction more than before in the two slot layouts: 84,008 microAlgo against 83,020, and 91,000 against 90,008.
- **What the fix costs here.** A call takes 2 opcodes more, and a call on slots 12 more for each run. The loads of 10,000 records paid 0 to 9,000 microAlgo more in fees. No deposit, box count or call count changed between the benchmark before the fix and after it.

### What is open in the engine

1. **A contract cannot ask the engine for a record.** There is no read call; a reader works out the box of a slot, and reads the directory for a position.
2. **Two clients that edit one list** each name places in the list as they read it. The contract checks that a place exists, not that it still holds the record that the client meant.
3. **A page id is never used again.** A list creates at most 65,535 pages in its life. This is read from the code.
4. **The directory is in the meta box.** A call needed a third box reference at 512 pages of 2,048 bytes. The largest list built has 552 pages; nothing larger was measured.
5. **The engine does not read lists that the other four libraries wrote,** and nothing converts one.
6. **Variable-size records have no layout.** They stay with the variable slots of OrderedList.
7. **Id widths of 1 and 3 bytes** are accepted and not tested. The tests use 2 and 4.
8. **The cost of the client's lookup** is not measured.

### A suggestion, not a measurement: one naming for Superbox and the engine

This is a proposal of this analysis. Nothing here was built or measured, and it says nothing about what the maintainers of Superbox plan.

The engine names its boxes in ARC-87 path notation: `<stem>.meta` and `<stem>[n]`. Superbox 2.x names them `name_m` and `name_<n>`. A dense list of the engine has the shape of a Superbox list, but neither reads the boxes of the other. Two ways would let lists written by either be read by the other:

- **A Superbox v3 that adopts the naming:** box names with a prefix and a path, `<prefix><path>.meta` and `<prefix><path>[n]`, in place of `name_m` and `name_<n>`.
- **A Superbox v2.x that reads both formats,** and keeps writing its own.

The names are not the only difference: the meta box of the engine has its own header and keeps the page directory at its end. Either way would have to settle that too.

## Findings: the platform

Seen on LocalNet while building, unless the item says otherwise.

- **Family box access is needed to read, not only to write.** With the flag off, `app_box_len` from the janitor fails with "may not read box". From an app of another creator it fails whatever the flag.
- **A contract method returns at most 1,018 bytes**, because a return value is a log and the logs of a call hold 1,024 bytes. So `insert` of OrderedList returns at most 254 ids of 4 bytes and `compact` of PackedList at most 63 moves. The library functions have no such limit.
- **An ABI argument carries at most 4,094 bytes of data.** A call may carry 16,384 bytes of arguments; the largest call here carries 16,018.
- **`ensureBudget` buys only what a call lacks.** A method that tops up before each small step pays for what it uses; one that asks once for the worst case pays for all of it.
- **A group has 190,400 opcodes:** 16 app calls and 256 top-ups of 700.
- **A simulation reports the box references that a call needs**, including the extra ones for boxes over 2,048 bytes.
- **Networks:** MainNet and TestNet ran consensus v43 when checked. OrderedList needs v42 or later (AVM 13); PackedList and BlobStorage compile to AVM 11.

## Problems and gaps

Ordered by how much they matter.

1. **A sparse delete in PackedList holds a large deposit.** A bitmap box is as long as its highest deleted slot needs, so one hole at slot 5,000 of a range holds 258,900 microAlgo, and one at slot 16,383 holds 827,700. For 2-byte records that is 324 times the record. The deposit comes back when the hole is reused, trimmed or compacted. Two smaller layouts are described in the research notes; neither is built.
2. **A 100-record fixed-layout remove is not cheaper.** It costs about 16,000 to 18,600 opcodes in these measurements because each bit is cleared; the variable layout was about 11,500 to 12,100. One-record removes are close, and fixed slots save work on insert, read and set.
3. **Calls by position grow with the list.** Past 500 pages the header box needs a second box reference, and a move stops fitting in one group at about 3,488 pages. Spreading the directory over boxes would lift this and is not built.
4. **A client cannot name the boxes of a call by position ahead of the call.** It keeps the order pages that it has read, or simulates the call.
5. **`compact_order` leaves a page that holds more than 75% as it is.**
6. **A removed variable-size record keeps its 2-byte table entry** until the slots after it in the box are free too. Fixed-size slots have no table entry but retain the bytes of interior holes.
7. **Family box access is all or nothing.** While it is on, every app of the same creator can read and write every box of the host. The janitor group switches it on and off around its calls.
8. **PackedList does not read lists that Superbox 2.x wrote**, and `compact` changes indexes, so a caller that stored an index must apply the returned moves.

The open points of the list engine are listed in its own section, under "What is open in the engine".

## How firm each figure is

| Figure | Basis |
|---|---|
| Opcodes, box references, fees and deposits in the tables above | measured on LocalNet |
| The first three rows of the bitmap deposit (slots 50, 500, 5,000) | measured |
| The bitmap deposit at slot 16,383 | computed from the box size and its name |
| Superbox 2.x ceiling of 2,032 data boxes | read from its code; no list was filled to it |
| OrderedList at 500 pages, and the 3,488 pages that fit a group | extrapolated from a measured list of 100,000 records in 261 pages |
| OrderedList deposit and operation tables, including the fixed/variable comparison | measured on LocalNet; repeated by committed benchmarks |
| `OrderedList` / `FixedOrderedList` / janitor bytecode sizes | compiled by LocalNet algod: 7,049 / 5,900 / 2,091 bytes |
| A Superbox 2.x list without deletes has the data boxes that PackedList expects | read from the code; not tested |
| A lookup of a missing box takes a box reference | a rule of the AVM; not tested here on its own |
| ShoreNet consensus version, and AVM 13 on FNet | not checked |
| List engine: opcodes, fees, deposits and the size of `ListEngine` (2,402 bytes) | measured on LocalNet with `projects/listengine/test/bench.localnet.test.ts`, at 10,000 records of 8, 16, 32 and 64 bytes and a blob of 1 MiB |
| Columns of PackedList, OrderedList and BlobStorage beside the engine | their own benchmarks, run again for the comparison; they give the figures already in this file |
| Crate at 10,353, 10,327, 3,302 and 3,320 bytes, 21 and 6 list methods; `box_ops` at 1,253 bytes | measured in StoreKit; not reproduced here |
| The three causes of the budget defect and their opcode counts; 1,041 and 100 plans; the fees of a save of 1,000 records | measured in StoreKit from execution traces; not reproduced here |
| 165 plans without a rejection, smallest margin of 18 opcodes; the 62 calls of the small case | measured here, by `test/budget.localnet.test.ts` and `test/listengine.localnet.test.ts` |
| Rejections before the fix: 11 of 80 and 15 of 86 calls | measured here once, with a script that is not in the repository; the engine has changed since |
| Engine limits: 65,535 pages in the life of a list, 4,294,967,295 items, ids of 1 to 4 bytes | read from the code; not reached in a test |
| The cost of finding a place off chain for an engine call | not measured |

## What was weighed and not built

| Option | Why not |
|---|---|
| An order key in front of each PackedList record | costs as much as the OrderedList index; order is left to an index that the caller keeps in the record |
| Shifting later records down to close a gap | rewrites every data box after the gap, so the cost grows with the list |
| A flag byte in each record, or a bitmap in each data box | bytes on every record for ever, and data boxes stop being pure records |
| Per-box lengths spread over several metadata boxes | a lookup still walks them at 27 opcodes for a box |
| Order keys in place of the order index | a contract could not read the record at a position without a sort |
| A forwarding stub for a record that outgrows its box | the second box is named by data in the first, so a client must read before it can name it |
| A pointer into a heap | every read needs the pointer, every resize leaves dead bytes, and the heap needs a compactor |
| The four libraries side by side in one contract | built in StoreKit and given up: 10,353 bytes and 21 list methods, by StoreKit's measurement. The list engine replaced it and is built here |
| Generic box calls with no structural check (`box_ops`) | 1,253 bytes in a StoreKit prototype, but it gives up validation on chain |

## Next steps

- **Decide on the bitmap deposit** (problem 1): keep the layout, add a start offset to the bitmap box, or use smaller ranges.
- **Adoption in StoreKit went another way.** `Crate` holds the four layouts through the list engine and does not import the three packages. The list of changes in the research notes describes the import, which was not done.
- **For the list engine:** measure what a client spends to find a place, build a list past 552 pages, and test id widths of 1 and 3 bytes.
- **Check ShoreNet** for consensus v42 or later before deploying OrderedList there.
- **Build a list past 500 pages** if lists of that size are expected, to replace the extrapolated ceiling with a measured one.
