import {
  abimethod,
  arc4,
  assert,
  Bytes,
  Contract,
  op,
} from "@algorandfoundation/algorand-typescript";
import type { bytes, uint64 } from "@algorandfoundation/algorand-typescript";

/*
 * The reader of a schema-pinned box of another app.
 *
 * `Bear`, `BearReader` and its method `count` ship from
 * `packages/contracts/src/bear-reader.algo.ts` of StoreKit and are here as
 * they are there. The method `range` is of this project.
 */

class Bear extends arc4.Struct<{
  count: arc4.Uint64;
  species: arc4.Str;
}> {}

/** Example consumer proving a schema-pinned foreign Crate box read. */
export class BearReader extends Contract {
  @abimethod({ readonly: true })
  count(storeApp: uint64, expectedHash: bytes<32>, path: string): uint64 {
    const [storedHash, hasSchemaHash] = op.AppGlobal.getExBytes(
      storeApp,
      Bytes("schema_hash"),
    );
    assert(
      hasSchemaHash && storedHash === expectedHash,
      "schema hash mismatch",
    );

    const [encodedBear, exists] = op.AppBox.get(storeApp, Bytes(`o_${path}`));
    assert(exists, "bear box does not exist");
    return arc4
      .convertBytes<Bear>(encodedBear, { strategy: "validate" })
      .count.asUint64();
  }

  /**
   * The `length` bytes at `start` of the field `path` of another app, after
   * the same check of its layout hash. `count` takes the whole box onto the
   * stack, which ends at 4,096 bytes; this reads a part of a box of any
   * size, and the caller decodes what it asked for.
   *
   * A call returns at most 1,018 bytes: the return value is a log, and the
   * logs of a call end at 1,024 bytes.
   */
  @abimethod({ readonly: true })
  range(
    storeApp: uint64,
    expectedHash: bytes<32>,
    path: string,
    start: uint64,
    length: uint64,
  ): bytes {
    const [storedHash, hasSchemaHash] = op.AppGlobal.getExBytes(
      storeApp,
      Bytes("schema_hash"),
    );
    assert(
      hasSchemaHash && storedHash === expectedHash,
      "schema hash mismatch",
    );

    return op.AppBox.extract(storeApp, Bytes(`o_${path}`), start, length);
  }
}
