import {
  abimethod,
  assert,
  BoxMap,
  Bytes,
  Contract,
  Global,
  GlobalState,
  Txn,
} from "@algorandfoundation/algorand-typescript";
import type { bytes } from "@algorandfoundation/algorand-typescript";
import * as schema from "./index.algo";

/**
 * Schemas on Algorand
 *
 * A host for the schema library: every schema method is the library
 * function of the same name, and has the ABI name that it has in StoreKit's
 * Crate contract. The documents are the boxes `d_<hash>` and the tags the
 * boxes `v_<tag>` of this app.
 *
 * It also holds fields, so that there is something for a reader to read:
 * the box `o_<path>` is the field `path`, as raw bytes.
 *
 * Only its creator can write. The library checks that for its own
 * functions; the field methods check it here.
 */
export class SchemaHost extends Contract {
  /** Human-readable name of this instance. Empty when unset. */
  contract_name = GlobalState<bytes>({
    key: "contract_name",
    initialValue: Bytes(""),
  });

  /**
   * `object` holds data, `schema-object` holds data and a local `d_`
   * document, and `schema` holds only a schema document. This host does
   * not hold the type against its fields: it writes them whatever the type.
   */
  contract_type = GlobalState<bytes>({
    key: "contract_type",
    initialValue: Bytes("object"),
  });

  /** ARC4 layout hash bound to this app; empty when no schema is configured. */
  schema_hash = GlobalState<bytes>({
    key: "schema_hash",
    initialValue: Bytes(""),
  });

  /** The fields: a box holds the ARC-4 bytes of one path. */
  bin = BoxMap<string, bytes>({ keyPrefix: "o_" });

  /** Set the required human-readable contract name. Creator only. */
  @abimethod({ name: "set_contract_name" })
  setContractName(name: bytes): void {
    schema.setContractName(name);
  }

  /** Set the contract type. Creator only. */
  @abimethod({ name: "set_contract_type" })
  setContractType(contract_type: bytes): void {
    schema.setContractType(contract_type);
  }

  /** Keep the ARC4 layout hash consumers must compare before decoding. */
  @abimethod({ name: "set_schema_hash" })
  setSchemaHash(hash: bytes): void {
    schema.setSchemaHash(hash);
  }

  /** Return the ARC4 layout hash, or empty bytes when no schema is bound. */
  @abimethod({ name: "get_schema_hash", readonly: true })
  getSchemaHash(): bytes {
    return schema.getSchemaHash();
  }

  /** Store the first chunk of a canonical schema document in `d_<hash>`. */
  @abimethod({ name: "set_schema" })
  setSchema(hash: bytes<32>, document: bytes): void {
    schema.setSchema(hash, document);
  }

  /** Append a further chunk to a schema document already stored in `d_`. */
  @abimethod({ name: "append_schema" })
  appendSchema(hash: bytes<32>, chunk: bytes): void {
    schema.appendSchema(hash, chunk);
  }

  /** Remove a schema document in `d_`. Creator only. */
  @abimethod({ name: "remove_schema" })
  removeSchema(hash: bytes<32>): void {
    schema.removeSchema(hash);
  }

  /** Enable or disable read-only access to this app's boxes from other apps. */
  @abimethod({ name: "set_foreign_reads" })
  setForeignReads(enabled: boolean): void {
    schema.setForeignReads(enabled);
  }

  /** Publish a write-once version tag in the reserved `v_` box namespace. */
  @abimethod({ name: "set_version" })
  setVersion(tag: string, hash: bytes): void {
    schema.setVersion(tag, hash);
  }

  /** Read the hash pinned to a version tag. */
  @abimethod({ name: "get_version", readonly: true })
  getVersion(tag: string): bytes {
    return schema.getVersion(tag);
  }

  /** Remove a version tag so the app can be deleted. Creator only. */
  @abimethod({ name: "remove_version" })
  removeVersion(tag: string): void {
    schema.removeVersion(tag);
  }

  /** Write raw ARC-4 bytes to the field `path`. Creator only. */
  @abimethod({ name: "set_bytes" })
  setBytes(path: string, value: bytes): void {
    assert(
      Txn.sender === Global.creatorAddress,
      "only the creator can call this",
    );
    this.bin(path).value = value;
  }

  /**
   * Append `value` to the field `path`, which must exist. Creator only. A
   * call carries about 2,000 bytes, so a field longer than that is written
   * in several calls: `set_bytes` first, then this.
   */
  @abimethod({ name: "append_bytes" })
  appendBytes(path: string, value: bytes): void {
    assert(
      Txn.sender === Global.creatorAddress,
      "only the creator can call this",
    );
    assert(this.bin(path).exists, "the box does not exist");
    const current = this.bin(path).length;
    this.bin(path).resize(current + value.length);
    this.bin(path).replace(current, value);
  }

  /** Delete the field `path`, if there is one. Creator only. */
  @abimethod()
  remove(path: string): void {
    assert(
      Txn.sender === Global.creatorAddress,
      "only the creator can call this",
    );
    if (this.bin(path).exists) this.bin(path).delete();
  }
}
