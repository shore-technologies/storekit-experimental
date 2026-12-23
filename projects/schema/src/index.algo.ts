import {
  assert,
  BoxMap,
  Bytes,
  Global,
  GlobalState,
  op,
  Txn,
} from "@algorandfoundation/algorand-typescript";
import type { bytes } from "@algorandfoundation/algorand-typescript";

/**
 * Schema: the layout hash of a store, its schema documents and its version
 * tags, in the state of the calling app.
 *
 * It is the schema code of StoreKit's Crate contract, which ships from
 * `packages/contracts/src/crate.algo.ts` of StoreKit. The methods there are
 * functions here, with the same names, the same bodies and the same
 * asserts. Two things differ:
 *
 * - a method of Crate reads the state of its contract through `this`. A
 *   function has no contract, so it names the same global or the same box
 *   prefix itself;
 * - `appendSchema` grows the box in place and writes the chunk at its end.
 *   Crate reads the document, appends to it on the stack and writes it
 *   back, and a value on the stack ends at 4,096 bytes: that body, built
 *   here, refused the chunk that took a document past them.
 *
 * ```ts
 * import { setSchema, setSchemaHash, setVersion } from "schema";
 *
 * setSchema(hash, document);
 * setVersion("v1.0.0", hash);
 * setSchemaHash(hash);
 * ```
 *
 * The state:
 *
 * | where  | name              | value                                      |
 * | ------ | ----------------- | ------------------------------------------ |
 * | global | `schema_hash`     | the layout hash, 32 bytes, or empty        |
 * | global | `contract_name`   | a name; the writes below need one          |
 * | global | `contract_type`   | `object`, `schema-object` or `schema`      |
 * | box    | `d_` + hash       | a schema document, at most 32,768 bytes    |
 * | box    | `v_` + tag        | the 32-byte hash that the tag names        |
 * | app    | foreign box reads | whether another app may read the boxes     |
 *
 * A function cannot reserve global state. The host declares the three
 * globals under these keys, with the values that Crate starts from: an
 * empty `schema_hash`, an empty `contract_name` and the `contract_type`
 * `object`. A function that reads a global fails while the global is not
 * there.
 *
 * A document is named by its hash: the box is `d_` and the 32 bytes. It is
 * written in chunks of at most 1,800 bytes, the first with `setSchema` and
 * the others with `appendSchema`. The functions do not compute the hash of
 * what they are given; whoever reads a document checks it.
 *
 * A tag is written once. A tag is at most 62 bytes, so that the box name
 * is at most 64.
 *
 * Every function that writes is for the creator of the app, as it is in
 * Crate. The opcode `app_params_set` behind `setForeignReads` is of AVM 13.
 */

/** Fails unless the creator calls and the app has a name. */
function onlyNamedCreator(): void {
  assert(
    Txn.sender === Global.creatorAddress,
    "only the creator can call this",
  );
  assert(
    GlobalState<bytes>({ key: "contract_name" }).value !== Bytes(""),
    "contract_name is required",
  );
}

function assertCanStoreSchema(): void {
  const contract_type = GlobalState<bytes>({ key: "contract_type" });
  assert(
    contract_type.value === Bytes("schema") ||
      contract_type.value === Bytes("schema-object"),
    "schema documents require contract_type 'schema' or 'schema-object'",
  );
}

/** Set the required human-readable contract name. Creator only. */
export function setContractName(name: bytes): void {
  assert(
    Txn.sender === Global.creatorAddress,
    "only the creator can call this",
  );
  assert(name !== Bytes(""), "contract_name must not be empty");
  GlobalState<bytes>({ key: "contract_name" }).value = name;
}

/** Set the contract type. Creator only. */
export function setContractType(contract_type: bytes): void {
  assert(
    Txn.sender === Global.creatorAddress,
    "only the creator can call this",
  );
  assert(
    contract_type === Bytes("object") ||
      contract_type === Bytes("schema-object") ||
      contract_type === Bytes("schema"),
    "contract_type must be 'object', 'schema-object' or 'schema'",
  );
  GlobalState<bytes>({ key: "contract_type" }).value = contract_type;
}

/** Keep the ARC4 layout hash consumers must compare before decoding. */
export function setSchemaHash(hash: bytes): void {
  assert(
    Txn.sender === Global.creatorAddress,
    "only the creator can call this",
  );
  assert(
    hash.length === 0 || hash.length === 32,
    "schema_hash must be 32 bytes",
  );
  GlobalState<bytes>({ key: "schema_hash" }).value = hash;
}

/** Return the ARC4 layout hash, or empty bytes when no schema is bound. */
export function getSchemaHash(): bytes {
  return GlobalState<bytes>({ key: "schema_hash" }).value;
}

/** Store the first chunk of a canonical schema document in `d_<hash>`. */
export function setSchema(hash: bytes<32>, document: bytes): void {
  const definitions = BoxMap<bytes, bytes>({ keyPrefix: "d_" });
  onlyNamedCreator();
  assertCanStoreSchema();
  assert(document.length > 0, "schema document must not be empty");
  assert(document.length <= 1800, "schema chunk is too large");
  assert(!definitions(hash).exists, "schema document already exists");
  definitions(hash).value = document;
}

/** Append a further chunk to a schema document already stored in `d_`. */
export function appendSchema(hash: bytes<32>, chunk: bytes): void {
  const definitions = BoxMap<bytes, bytes>({ keyPrefix: "d_" });
  onlyNamedCreator();
  assertCanStoreSchema();
  assert(definitions(hash).exists, "schema document does not exist");
  assert(chunk.length > 0, "schema chunk must not be empty");
  assert(chunk.length <= 1800, "schema chunk is too large");
  const current = definitions(hash).length;
  assert(current + chunk.length <= 32768, "schema document is too large");
  definitions(hash).resize(current + chunk.length);
  definitions(hash).replace(current, chunk);
}

/** Remove a schema document in `d_`. Creator only. */
export function removeSchema(hash: bytes<32>): void {
  const definitions = BoxMap<bytes, bytes>({ keyPrefix: "d_" });
  onlyNamedCreator();
  if (definitions(hash).exists) definitions(hash).delete();
}

/** Enable or disable read-only access to this app's boxes from other apps. */
export function setForeignReads(enabled: boolean): void {
  assert(
    Txn.sender === Global.creatorAddress,
    "only the creator can call this",
  );
  op.AppParamsSet.appForeignBoxReads(enabled);
}

/** Publish a write-once version tag in the reserved `v_` box namespace. */
export function setVersion(tag: string, hash: bytes): void {
  const versions = BoxMap<string, bytes>({ keyPrefix: "v_" });
  onlyNamedCreator();
  assert(Bytes(tag).length > 0, "version tag must not be empty");
  assert(Bytes(tag).length <= 62, "version tag is too long");
  assert(hash.length === 32, "version hash must be 32 bytes");
  assert(!versions(tag).exists, "version tag already exists");
  versions(tag).value = hash;
}

/** Read the hash pinned to a version tag. */
export function getVersion(tag: string): bytes {
  const versions = BoxMap<string, bytes>({ keyPrefix: "v_" });
  assert(versions(tag).exists, "version tag does not exist");
  return versions(tag).value;
}

/** Remove a version tag so the app can be deleted. Creator only. */
export function removeVersion(tag: string): void {
  const versions = BoxMap<string, bytes>({ keyPrefix: "v_" });
  onlyNamedCreator();
  if (versions(tag).exists) versions(tag).delete();
}
