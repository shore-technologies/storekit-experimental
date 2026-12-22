# Box storage libraries for Algorand TypeScript

Four libraries that store data in the boxes of an Algorand app. Each is a project of its own, with its own README, tests and tooling.

| Project | Package | Use it for | Box names |
|---|---|---|---|
| [`projects/packedlist`](projects/packedlist) | `packed-list` | fixed-size records, append-mostly, with no per-record overhead; a read costs the same anywhere in the list | `p_<name>.meta`, `p_<name>[n]`, `p_<name>.free[m]` |
| [`projects/orderedlist`](projects/orderedlist) | `ordered-list` | fixed- or variable-size records that are inserted, moved and removed, with stable ids and on-chain position reads | `q_<name>.meta`, `q_<name>.order[n]`, `q_<name>.slots[n]`; variable lists may also use `.spill[id]` |
| [`projects/blob`](projects/blob) | `blob` | one byte string larger than a box | `b_<name>.meta`, `b_<name>[n]` |
| [`projects/superbox`](projects/superbox) | `@d13co/superbox` | Superbox 2.x, the list library that the others grew out of | `name_m`, `name_<n>` |

## Which one

- **A single value of up to 32 KiB** needs none of them: it is one box.
- **Many records of one size that are mostly appended:** PackedList. A record costs its own bytes and nothing more, and a delete flags the slot until the caller reuses or compacts it.
- **Fixed-size records that shift or reorder:** OrderedList's `ordered-list/fixed` entry point. It stores a bitmap and raw records, with no length table or spill boxes.
- **Variable-size records that shift, reorder or resize:** OrderedList's default entry point. It uses slotted pages and predictable spill boxes so ids stay stable when records grow.
- **One value larger than a box:** BlobStorage.

PackedList is the layout of Superbox reworked: no size ceiling, a lookup by arithmetic, and deletes that move no record. It does not read lists that Superbox wrote. Superbox 2.x itself is unchanged and is documented in [its README](projects/superbox/README.md). OrderedList's fixed and variable slot layouts share the same order index and janitor; the benchmark in its project compares both with PackedList.

## Shape of a project

The three new projects have one shape:

| Path | What it holds |
|---|---|
| `src/index.algo.ts` | the library: functions without a prefix, such as `create`, `insert` and `get`, that act on the boxes of the calling app |
| `src/<name>.algo.ts` | a contract that holds the same functions as ABI methods and buys their opcode budget |
| `artifacts/` | the compiled contract: TEAL, ARC-32 and ARC-56 |
| `clients/<name>/` | the typed client, generated from the ARC-56 file |
| `clients/layout.ts` | off chain: box names, encodings and a reader that checks the boxes of a list against each other |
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
