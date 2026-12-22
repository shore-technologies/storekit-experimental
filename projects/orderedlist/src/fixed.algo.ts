import { Global } from "@algorandfoundation/algorand-typescript";
import type { bytes, uint64 } from "@algorandfoundation/algorand-typescript";
import {
  count as orderCount,
  exists as orderExists,
  idAt as orderIdAt,
  move as orderMove,
} from "./order.algo";
import * as fixed from "./fixed-core.algo";

/**
 * OrderedList: fixed-size records in the boxes of the calling app.
 *
 * Records live in bitmap slot boxes and the order index stores their stable
 * ids. A run is the records back to back, with no length prefixes.
 */

/** Creates the empty list `name` with records of `recordSize` bytes. */
export function create(
  name: string,
  recordSize: uint64,
  idWidth: uint64,
  recordType: string,
): void {
  fixed.create(
    Global.currentApplicationId.id,
    name,
    recordSize,
    idWidth,
    recordType,
  );
}

export function exists(name: string): boolean {
  return orderExists(Global.currentApplicationId.id, name);
}

/** The number of live records. */
export function count(name: string): uint64 {
  return orderCount(Global.currentApplicationId.id, name);
}

/** Appends whole records back to back; returns their ids. */
export function insert(
  name: string,
  pos: uint64,
  records: bytes,
  reuse: bytes,
): bytes {
  return fixed.insert(
    Global.currentApplicationId.id,
    name,
    pos,
    records,
    reuse,
  );
}

/** Reads the record of a live id. */
export function get(name: string, id: uint64): bytes {
  return fixed.get(Global.currentApplicationId.id, name, id);
}

/** Removes a run and frees its slot bits. */
export function remove(name: string, pos: uint64, n: uint64): uint64 {
  return fixed.remove(Global.currentApplicationId.id, name, pos, n);
}

/** Overwrites one fixed-size record in place. */
export function set(name: string, id: uint64, record: bytes): void {
  fixed.set(Global.currentApplicationId.id, name, id, record);
}

/** The lowest free id in a slot box, or the first fresh id. */
export function firstFree(name: string, slotBox: uint64): uint64 {
  return fixed.firstFree(Global.currentApplicationId.id, name, slotBox);
}

/** Deletes the list in bounded steps. */
export function drop(name: string, maxBoxes: uint64): uint64 {
  return fixed.drop(Global.currentApplicationId.id, name, maxBoxes);
}

/** The id at a position in the shared order index. */
export function idAt(name: string, pos: uint64): uint64 {
  return orderIdAt(Global.currentApplicationId.id, name, pos);
}

/** The record at a position in the shared order index. */
export function getAt(name: string, pos: uint64): bytes {
  const app = Global.currentApplicationId.id;
  return fixed.get(app, name, orderIdAt(app, name, pos));
}

/** Moves a run in the shared order index without touching slot boxes. */
export function move(name: string, from: uint64, to: uint64, n: uint64): void {
  orderMove(Global.currentApplicationId.id, name, from, to, n);
}
