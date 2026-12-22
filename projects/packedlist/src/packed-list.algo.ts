import {
  abimethod,
  assert,
  Bytes,
  Contract,
  ensureBudget,
  op,
  OpUpFeeSource,
} from "@algorandfoundation/algorand-typescript";
import type { bytes, uint64 } from "@algorandfoundation/algorand-typescript";
import * as list from "./index.algo";
import type { PackedListMeta } from "./index.algo";

/** Boxes that `drop` deletes between two top-ups of the budget. */
const DROP_STEP: uint64 = 8;

/**
 * Packed lists on Algorand
 *
 * A host for PackedList: every method is the library function of the same
 * name, with the opcode budget that it needs. The lists are the boxes
 * `p_<name>.meta`, `p_<name>[n]` and `p_<name>.free[m]` of this app.
 *
 * Anyone may call it. A contract that owns its lists imports the functions
 * instead and guards them itself.
 *
 * Two limits are those of an app call and not of the library. An argument
 * is at most 4,096 bytes with its two ABI length bytes, so a call appends
 * 4,094 bytes of records. A return value is a log, and the logs of a call
 * hold 1,024 bytes, so `get` returns a record of at most 1,018 bytes and
 * `compact` at most 63 moves; read a larger record from its box.
 *
 * `ensureBudget` buys only what a call lacks, so the methods that work on
 * many slots or boxes take them one at a time and top up before each.
 */
export class PackedList extends Contract {
  /** Opcodes to drop the deleted slots at the end of one data box. */
  private perTrim(valuesPerBox: uint64): uint64 {
    return 4000 + valuesPerBox / 8;
  }

  /** Create the empty list `name`. */
  @abimethod()
  create(
    name: string,
    max_box_size: uint64,
    value_size: uint64,
    value_schema: string,
  ): void {
    list.create(name, max_box_size, value_size, value_schema);
  }

  /** Append whole records at the end; returns the new `high`. */
  @abimethod()
  append(name: string, data: bytes): uint64 {
    const h = list.meta(name);
    const boxes: uint64 = data.length / (h.valuesPerBox * h.valueSize) + 2;
    ensureBudget(700 + 250 * boxes, OpUpFeeSource.GroupCredit);
    return list.append(name, data);
  }

  /** Write records into the deleted slots of `slots`, 8 bytes for each. */
  @abimethod()
  insert(name: string, slots: bytes, data: bytes): void {
    const size: uint64 = list.meta(name).valueSize;
    assert(
      slots.length % 8 === 0 && data.length === (slots.length / 8) * size,
      "ERR:DATALEN",
    );
    let i: uint64 = 0;
    while (i < slots.length) {
      ensureBudget(2000, OpUpFeeSource.GroupCredit);
      list.insert(
        name,
        op.extract(slots, i, 8),
        op.extract(data, (i / 8) * size, size),
      );
      i += 8;
    }
  }

  /** Overwrite the record of a live slot. */
  @abimethod()
  set(name: string, index: uint64, value: bytes): void {
    list.set(name, index, value);
  }

  /** Flag the slot as deleted; returns the number of live records. */
  @abimethod()
  remove(name: string, index: uint64): uint64 {
    ensureBudget(900, OpUpFeeSource.GroupCredit);
    return list.remove(name, index);
  }

  /**
   * Drop the deleted slots at the end of the list, in `max_boxes` data
   * boxes at most; returns the new `high`.
   */
  @abimethod()
  trim(name: string, max_boxes: uint64): uint64 {
    const h = list.meta(name);
    let high: uint64 = h.high;
    let left: uint64 = max_boxes;
    while (left > 0) {
      ensureBudget(this.perTrim(h.valuesPerBox), OpUpFeeSource.GroupCredit);
      const next = list.trim(name, 1);
      if (next === high) break;
      high = next;
      left -= 1;
    }
    return high;
  }

  /**
   * Fill the deleted slots of `slots`, 8 bytes for each, with records from
   * the end of the list; returns the moves, 16 bytes for each: the index
   * that a record had and the one that it has now.
   */
  @abimethod()
  compact(name: string, slots: bytes): bytes {
    assert(slots.length % 8 === 0, "ERR:DATALEN");
    const h = list.meta(name);
    let moves = Bytes();
    if (slots.length === 0) {
      // No slot to fill: the deleted slots at the end go all the same.
      ensureBudget(this.perTrim(h.valuesPerBox), OpUpFeeSource.GroupCredit);
      return list.compact(name, slots);
    }
    let i: uint64 = 0;
    while (i < slots.length) {
      // A move, and the deleted slots that it leaves at the end.
      ensureBudget(
        2500 + 2 * this.perTrim(h.valuesPerBox),
        OpUpFeeSource.GroupCredit,
      );
      moves = moves.concat(list.compact(name, op.extract(slots, i, 8)));
      i += 8;
    }
    return moves;
  }

  /**
   * Delete the list, `max_boxes` boxes at most in a call; returns 0 when it
   * is gone.
   */
  @abimethod()
  drop(name: string, max_boxes: uint64): uint64 {
    let left: uint64 = max_boxes;
    let rest: uint64 = 1;
    while (rest > 0) {
      const boxes: uint64 = left > DROP_STEP ? DROP_STEP : left;
      ensureBudget(700 + 150 * boxes, OpUpFeeSource.GroupCredit);
      rest = list.drop(name, boxes);
      left -= boxes;
      if (left === 0) break;
    }
    return rest;
  }

  @abimethod({ readonly: true })
  exists(name: string): boolean {
    return list.exists(name);
  }

  /** The header of the list. */
  @abimethod({ readonly: true })
  meta(name: string): PackedListMeta {
    return list.meta(name);
  }

  /** The number of live records. */
  @abimethod({ readonly: true })
  count(name: string): uint64 {
    return list.count(name);
  }

  /** The data box of a slot and the offset of its record in the box. */
  @abimethod({ readonly: true })
  locate(name: string, index: uint64): [uint64, uint64] {
    return list.locate(name, index);
  }

  /** The record of a live slot. */
  @abimethod({ readonly: true })
  get(name: string, index: uint64): bytes {
    return list.get(name, index);
  }

  /** Whether the slot holds a record. */
  @abimethod({ name: "is_live", readonly: true })
  isLive(name: string, index: uint64): boolean {
    return list.isLive(name, index);
  }

  /** Does nothing: a call of it carries box references for its group. */
  @abimethod()
  noop(): void {}
}
