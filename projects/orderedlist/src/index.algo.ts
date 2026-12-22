import { Global } from "@algorandfoundation/algorand-typescript";
import type { bytes, uint64 } from "@algorandfoundation/algorand-typescript";
import * as core from "./core.algo";

/**
 * OrderedList: variable-size records in the boxes of the calling app.
 *
 * A record has an id that does not change while the record lives, and the
 * list keeps the order of the ids apart from the records, so an insert or a
 * move writes a few bytes of ids and no record.
 *
 * ```ts
 * import { create, insert, get } from "ordered-list";
 *
 * create("bears", 64, 4, "(uint64,string)");
 * const ids = insert("bears", 0, run, Bytes());
 * const bear = get("bears", op.extractUint32(ids, 0));
 * ```
 *
 * A run of records is one byte string: each record is a 2-byte length
 * followed by its bytes.
 */

/**
 * Creates the empty list `name`.
 *
 * @param sizeHint the expected size of a record, 0 to 4,094 bytes
 * @param idWidth the bytes of an id in the order index: 2 allows 65,536 ids, 4 allows 2^32
 * @param recordType what a record is, for readers; the list does not use it
 */
export function create(
  name: string,
  sizeHint: uint64,
  idWidth: uint64,
  recordType: string,
): void {
  core.create(
    Global.currentApplicationId.id,
    name,
    sizeHint,
    idWidth,
    recordType,
  );
}

export function exists(name: string): boolean {
  return core.exists(Global.currentApplicationId.id, name);
}

/** The number of live records. */
export function count(name: string): uint64 {
  return core.count(Global.currentApplicationId.id, name);
}

/**
 * Inserts a run of records before position `pos`; `pos` equal to the count
 * appends. The first records take the free ids that `reuse` names, and the
 * others take fresh ids.
 *
 * @param reuse free ids to take before fresh ones, `idWidth` bytes each
 * @returns the ids of the records, `idWidth` bytes each
 */
export function insert(
  name: string,
  pos: uint64,
  records: bytes,
  reuse: bytes,
): bytes {
  return core.insert(Global.currentApplicationId.id, name, pos, records, reuse);
}

/**
 * Removes the `n` records from position `pos` on. Their bytes are released
 * in the same call and their ids are free again.
 *
 * @returns the number of records that the list has left
 */
export function remove(name: string, pos: uint64, n: uint64): uint64 {
  return core.remove(Global.currentApplicationId.id, name, pos, n);
}

/**
 * Moves the `n` records from position `from` on, so that the first of them
 * ends at position `to`. No record is written.
 */
export function move(name: string, from: uint64, to: uint64, n: uint64): void {
  core.move(Global.currentApplicationId.id, name, from, to, n);
}

/** The record of a live id. */
export function get(name: string, id: uint64): bytes {
  return core.get(Global.currentApplicationId.id, name, id);
}

/**
 * Writes the record of a live id. The record may change its length; its id
 * does not change.
 */
export function set(name: string, id: uint64, record: bytes): void {
  core.set(Global.currentApplicationId.id, name, id, record);
}

/** The id of the record at a position. */
export function idAt(name: string, pos: uint64): uint64 {
  return core.idAt(Global.currentApplicationId.id, name, pos);
}

/** The record at a position. */
export function getAt(name: string, pos: uint64): bytes {
  const app = Global.currentApplicationId.id;
  return core.get(app, name, core.idAt(app, name, pos));
}

/**
 * The lowest free id of slot box `slotBox`, for an insert to name in
 * `reuse`, or the first fresh id when the box has no free id.
 */
export function firstFree(name: string, slotBox: uint64): uint64 {
  return core.firstFree(Global.currentApplicationId.id, name, slotBox);
}

/**
 * Deletes the list in steps: a call deletes `maxBoxes` boxes at most. The
 * first call ends the list, so every other function fails on it from then
 * on, and the name is free again when the last box is gone.
 *
 * @returns 0 when the list is gone; otherwise call again
 */
export function drop(name: string, maxBoxes: uint64): uint64 {
  return core.drop(Global.currentApplicationId.id, name, maxBoxes);
}
