# schema

The schema project is the on-chain part of StoreKit's schema design as a project of its own: an app says which layout its boxes have with a hash in its global state, keeps the schema documents and their version tags in boxes, and a contract in another app decodes one of its boxes only when the hash is the one that it was built for.

The code ships from StoreKit. `src/index.algo.ts` is the schema code of the Crate contract, `packages/contracts/src/crate.algo.ts` there, as functions; `src/reader.algo.ts` is `packages/contracts/src/bear-reader.algo.ts` with one method added. The project depends on no `@store-kit/*` package. What differs from StoreKit is listed under "What differs from StoreKit".

This is the first step: the library, a host, a reader and their tests. The schema compiler and a benchmark are not in the project.

## Use

A contract imports the functions it needs. They act on the state of the calling app.

```ts
import { setSchema, setSchemaHash, setVersion } from "schema";

setSchema(hash, document);
setVersion("v1.0.0", hash);
setSchemaHash(hash);
```

The host declares the three globals that the functions read and write, because a function cannot reserve global state:

```ts
contract_name = GlobalState<bytes>({
  key: "contract_name",
  initialValue: Bytes(""),
});
contract_type = GlobalState<bytes>({
  key: "contract_type",
  initialValue: Bytes("object"),
});
schema_hash = GlobalState<bytes>({
  key: "schema_hash",
  initialValue: Bytes(""),
});
```

The `SchemaHost` contract in `src/schema-host.algo.ts` holds the functions as ABI methods, under the ABI names that they have in Crate, and three methods for fields. The `BearReader` contract in `src/reader.algo.ts` reads a field of another app.

| Import          | What it is                                    |
| --------------- | --------------------------------------------- |
| `schema`        | the library functions, for a contract         |
| `schema/client` | the typed client of the `SchemaHost` contract |
| `schema/reader` | the typed client of the `BearReader` contract |

## Functions

Every function that writes is for the creator of the app: `only the creator can call this`.

| Function                    | What it does                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------------- |
| `setSchemaHash(hash)`       | sets the layout hash: 32 bytes, or none to clear it                                                  |
| `getSchemaHash()`           | the layout hash, or empty bytes                                                                      |
| `setSchema(hash, document)` | creates the document `hash` from its first chunk of 1 to 1,800 bytes; fails when the document exists |
| `appendSchema(hash, chunk)` | appends a chunk of 1 to 1,800 bytes to a document that exists, up to 32,768 bytes                    |
| `removeSchema(hash)`        | deletes the document, if there is one                                                                |
| `setVersion(tag, hash)`     | writes the tag: 1 to 62 bytes, for a hash of 32 bytes; fails when the tag exists                     |
| `getVersion(tag)`           | the hash of the tag; fails when there is none                                                        |
| `removeVersion(tag)`        | deletes the tag, if there is one                                                                     |
| `setForeignReads(enabled)`  | lets other apps read the boxes of this app, or stops them                                            |
| `setContractName(name)`     | sets the name of the app, which must not be empty                                                    |
| `setContractType(type)`     | sets the type: `object`, `schema-object` or `schema`                                                 |

- The document and tag functions that write need a name: `contract_name is required`. `setSchema` and `appendSchema` also need the type `schema` or `schema-object`.
- The functions do not compute a hash. A document is stored under the hash that the caller gives, and whoever reads it checks it.
- A tag is written once while it is there. The creator can remove it, and the tag is then free again.
- The host adds `set_bytes(path, value)`, `append_bytes(path, value)` and `remove(path)` for its fields, creator only. It does not hold the type of the app against them.

The reader has two methods. Both check that the global `schema_hash` of the other app is the hash that they are given, and fail with `schema hash mismatch` when it is not.

| Method                                               | What it does                                                                 |
| ---------------------------------------------------- | ---------------------------------------------------------------------------- |
| `count(storeApp, expectedHash, path)`                | reads the field `path` as a `Bear`, `(uint64,string)`, and returns its count |
| `range(storeApp, expectedHash, path, start, length)` | the `length` bytes at `start` of the field, at most 1,018                    |

## Boxes

| Where  | Name            | Content                                                                    |
| ------ | --------------- | -------------------------------------------------------------------------- |
| box    | `d_` + hash     | a schema document: the name is `d_` and the 32 bytes of the hash, 34 bytes |
| box    | `v_<tag>`       | the 32-byte hash that the tag names                                        |
| box    | `o_<path>`      | a field of the host, as raw bytes                                          |
| global | `schema_hash`   | the layout hash, 32 bytes, or empty                                        |
| global | `contract_name` | the name of the app; empty at first                                        |
| global | `contract_type` | `object` at first, `schema-object` or `schema`                             |

Whether other apps may read the boxes is not in a box or a global: it is a parameter of the app, `foreignBoxReads` in what algod returns for it.

## What differs from StoreKit

- **Functions for methods.** A method of Crate reads its state through `this`; a function names the same global or the same box prefix itself. The asserts and their messages are those of Crate.
- **`appendSchema` grows the box in place.** It resizes the box and writes the chunk at its end. Crate reads the document, appends on the stack and writes it back, and a value on the stack ends at 4,096 bytes. With that body a document stopped there: the copied body in this host refused the chunk that took a document to 4,800 bytes, and the Crate artifact of StoreKit, built at its commit `fdc7b22`, took a document to 4,096 bytes and refused one byte more, both with `concat produced a too big byte-array`. Both were measured on a LocalNet with a script that is not in the project. StoreKit took the body of this project in its commit `20d06c3`, and `concat` of a field with it: there the two are the same again.
- **`range` in the reader.** `count` is as it is in StoreKit. `range` is new: `count` reads the whole box onto the stack, so it fails for a field of more than 4,096 bytes.
- **Not taken over.** The `schema_app_id` global of Crate and its three `get_contract_name`, `get_contract_type` and `get_schema_app_id` methods, its events, its lists, `reclaim` and its delete call.
- **Its own program.** The host is not Crate: its size and its costs are not those of Crate.

## What the tests show

Every figure here is from a test of this project on a LocalNet, or from the artifacts.

- **Program sizes.** The approval program of `SchemaHost` is 877 bytes and that of `BearReader` 271 bytes, from the ARC-56 files.
- **A document of 32,768 bytes** takes 19 calls and a deposit of 13,123,300 microAlgo: 2,500 for the box and 400 for each of the 34 bytes of its name and the 32,768 of its value.
- **Box references set the size of a group.** A group reads and writes 2,048 bytes of boxes for each box reference of its calls, and a call carries eight. One call grows a document to 16,384 bytes; one byte more fails with `write budget exceeded`. Past that, every call that names the document, `removeSchema` too, needs a second app call in its group for the references: a box of 32,768 bytes takes sixteen.
- **A foreign read needs three things.** The host has foreign reads on, and the call of the reader lists the app and the box. While foreign reads are off the network refuses the read with `foreign app <id> may not read box of <id>`, and `family app` in place of `foreign app` when both apps have one creator. A new app has them off. The hash is checked before the box is read, and that check needs no foreign reads.
- **A box that is not the struct is refused**: `invalid tuple encoding` for three bytes, `invalid number of bytes for Bear` for a `Bear` with one byte after it.
- **A field of more than 4,096 bytes is read by ranges.** A `Bear` of 6,012 bytes fails in `count` with `app_box_get produced a too big byte-array`. `range` reads it, 1,000 bytes a call in the test, and each call needs the three references of the whole box however short the range is.
- **A tag of 62 bytes is the longest.** With `v_` its box name is 64 bytes. A tag of 63 is refused by the contract; when the call lists the box of the tag, the network refuses that reference first.

## Limits

- The contracts compile to AVM 13: the foreign box reads and `app_params_set` need it.
- A return value is a log, and the logs of one call hold 1,024 bytes, so `range` returns at most 1,018 bytes.
- A field of the host that is longer than a call carries is written with `set_bytes` and then `append_bytes`. The tests send 1,800 bytes a call.

## Develop

```sh
npm install
npm run build       # compile the contracts, generate and compile the clients
npm run typecheck
npm run lint
npm run format:check
npm test            # needs a LocalNet: algod on 4001, KMD on 4002
```

The tests are LocalNet tests in `test/*.localnet.test.ts`. `test/schema.localnet.test.ts` has the layout hash, the documents, the tags and the foreign reads flag of the host: what a call writes is read back from the chain, and each assert of the library is met with its message. `test/reader.localnet.test.ts` has the reader in a second app. Its calls, and the calls of the test of the reference limit, are sent with the references that the test lists and no others.
