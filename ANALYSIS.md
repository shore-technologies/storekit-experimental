# Analysis: packing and mutation in box storage

This file collects the findings of the work in this repository in one place. The detail behind each is in the README of the project it concerns and in [`docs/storage-tiers-research.md`](docs/storage-tiers-research.md).

## The question and the answer

**Question:** Superbox packs records densely but cannot insert, reorder or compact. Can one layout keep the packing and make mutations cheap?

**Answer:** no single layout does both, so the work is split into three tiers, each built and tested here.

- Order has to be stored somewhere. An index of ids, or a key in each record, costs 4 to 7 bytes for a record either way. A layout with no overhead for a record cannot also keep an order that is cheap to change.
- The limits of Superbox 2.x all come from one choice: a delete that keeps order. It leaves data boxes of different lengths, so the metadata holds a length for each box and every lookup walks them.
- Dropping that choice gives PackedList: no size ceiling and a lookup that costs the same anywhere.
- Paying for the index gives OrderedList: an insert or a move edits ids and leaves the records where they are. Fixed slots keep that order index but skip the per-record length table.

| Data | Tier | Project |
|---|---|---|
| One value of up to 32 KiB | one box (ARC-87 store, not built here) | none |
| Fixed-size records, mostly appended | PackedList | [`projects/packedlist`](projects/packedlist) |
| Fixed-size records that shift or reorder | OrderedList, fixed slots | [`projects/orderedlist`](projects/orderedlist) |
| Variable-size records that shift, reorder or resize | OrderedList, variable slots | [`projects/orderedlist`](projects/orderedlist) |
| One byte string larger than a box | BlobStorage | [`projects/blob`](projects/blob) |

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

## Next steps

- **Decide on the bitmap deposit** (problem 1): keep the layout, add a start offset to the bitmap box, or use smaller ranges.
- **Adopt the tiers in `storekit-reloaded`.** `Crate` would import the three packages in place of its vendored Superbox, and `planList` would emit insert, remove and move runs. None of this is done; the list of changes is in the research notes.
- **Check ShoreNet** for consensus v42 or later before deploying OrderedList there.
- **Build a list past 500 pages** if lists of that size are expected, to replace the extrapolated ceiling with a measured one.
