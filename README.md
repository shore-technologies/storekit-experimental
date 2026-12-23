# Box storage libraries for Algorand TypeScript

Five libraries that store data in the boxes of an Algorand app. Each is a project of its own, with its own README, tests and tooling.

| Project | Package | Use it for | Box names |
|---|---|---|---|
| [`projects/packedlist`](projects/packedlist) | `packed-list` | fixed-size records, append-mostly, with no per-record overhead; a read costs the same anywhere in the list | `p_<name>.meta`, `p_<name>[n]`, `p_<name>.free[m]` |
| [`projects/orderedlist`](projects/orderedlist) | `ordered-list` | fixed- or variable-size records that are inserted, moved and removed, with stable ids and on-chain position reads | `q_<name>.meta`, `q_<name>.order[n]`, `q_<name>.slots[n]`; variable lists may also use `.spill[id]` |
| [`projects/blob`](projects/blob) | `blob` | one byte string larger than a box | `b_<name>.meta`, `b_<name>[n]` |
| [`projects/listengine`](projects/listengine) | `list-engine` | the layouts of the other four on one box format: dense lists, slot lists, ordered lists and blobs of fixed-size items, behind six calls that are told the place and check the structure | `<stem>.meta`, `<stem>[n]`, `<stem>.slots[n]` |
| [`projects/superbox`](projects/superbox) | `@d13co/superbox` | Superbox 2.x, the list library that the others grew out of | `name_m`, `name_<n>` |

A sixth project, [`projects/schema`](projects/schema), is not a storage library. It is the on-chain part of StoreKit's schema design: an app names the layout of its boxes with a hash in its global state, keeps schema documents in `d_<hash>` and version tags in `v_<tag>`, and a contract in another app reads a box only when the hash matches. It has the shape of the four new projects and builds for AVM 13.

## Which one

- **A single value of up to 32 KiB** needs none of them: it is one box.
- **Many records of one size that are mostly appended:** PackedList. A record costs its own bytes and nothing more, and a delete flags the slot until the caller reuses or compacts it.
- **Fixed-size records that shift or reorder:** OrderedList's `ordered-list/fixed` entry point. It stores a bitmap and raw records, with no length table or spill boxes.
- **Variable-size records that shift, reorder or resize:** OrderedList's default entry point. It uses slotted pages and predictable spill boxes so ids stay stable when records grow.
- **One value larger than a box:** BlobStorage.
- **Several of these layouts in one contract, where program size counts:** the list engine. It is one library of 2,402 bytes with its host contract, and it has no call that reads and none that finds a place: the client names the page, the offset and the slot id, and the contract checks them.

PackedList is the layout of Superbox reworked: no size ceiling, a lookup by arithmetic, and deletes that move no record. It does not read lists that Superbox wrote. Superbox 2.x itself is unchanged and is documented in [its README](projects/superbox/README.md). OrderedList's fixed and variable slot layouts share the same order index and janitor; the benchmark in its project compares both with PackedList.

The list engine is the four layouts on one format: a paged sequence and a slot store, of which a list has one or both. A dense list has the shape of a Superbox list, a slot list that of a PackedList, an ordered list that of OrderedList's fixed slots, and a blob that of BlobStorage. It is a format of its own: it does not read boxes that the other four libraries wrote, and they do not read its boxes. Variable-size records have no layout in it. [Its README](projects/listengine/README.md) sets its measured costs beside those of the other projects.

## Shape of a project

The four new projects have one shape:

| Path | What it holds |
|---|---|
| `src/index.algo.ts` | the library: functions without a prefix, such as `create`, `insert` and `get`, that act on the boxes of the calling app. The list engine has six: `create`, `insert`, `remove`, `set`, `move` and `drop` |
| `src/<name>.algo.ts` | a contract that holds the same functions as ABI methods and buys their opcode budget. The functions of the list engine buy their own, and its contract adds the budget of the later calls of its group |
| `artifacts/` | the compiled contract: TEAL, ARC-32 and ARC-56 |
| `clients/<name>/` | the typed client, generated from the ARC-56 file |
| `clients/layout.ts` | off chain: box names, encodings and a reader that checks the boxes of a list against each other. In `projects/listengine` it also holds the model of the contract and the builder that turns edits into calls |
| `test/*.localnet.test.ts` | tests on a LocalNet, and the benchmark |

```sh
cd projects/orderedlist
npm install
npm run build
npm test            # needs a LocalNet: algod on 4001, KMD on 4002
```

`projects/superbox` is an AlgoKit project; its README says how to work on it.

## Costs and design notes

- [`ANALYSIS.md`](ANALYSIS.md) goes over all the findings in one file: what was measured, the problems that are open, and how firm each figure is.
- The measured costs of each tier are in its README.
- [`docs/storage-tiers-research.md`](docs/storage-tiers-research.md) sets the tiers side by side, records what the build found about the platform, and describes the options that were weighed and not built.
