import {
  abimethod,
  assert,
  Contract,
  ensureBudget,
  Global,
  op,
  OpUpFeeSource,
  Txn,
} from "@algorandfoundation/algorand-typescript";
import type { bytes, uint64 } from "@algorandfoundation/algorand-typescript";
import { release, unlink } from "./core.algo";
import { readHeader } from "./order.algo";
import type { Header } from "./order.algo";
import * as list from "./index.algo";

/** Opcodes to pass one entry of the page directory on the way to a position. */
const PER_PAGE: uint64 = 28;
/** Ids that `remove` frees between two top-ups of the budget. */
const FREE_STEP: uint64 = 16;
/** Boxes that `drop` deletes between two top-ups of the budget. */
const DROP_STEP: uint64 = 4;

/**
 * Ordered lists on Algorand
 *
 * A host for OrderedList: every method is the library function of the same
 * name, with the opcode budget that it needs. The lists are the boxes
 * `q_<name>.meta`, `q_<name>.order[n]`, `q_<name>.slots[n]` and
 * `q_<name>.spill[id]` of this app.
 *
 * Anyone may call it. A contract that owns its lists imports the functions
 * instead and guards them itself.
 *
 * Two limits are those of an app call and not of the library. An argument
 * is at most 4,096 bytes with its two ABI length bytes, so a run is at most
 * 4,094 bytes and a record in it 4,092. A return value is a log, and the
 * logs of a call hold 1,024 bytes, so `get` and `get_at` return a record of
 * at most 1,018 bytes, and `insert` returns at most 254 ids of 4 bytes or
 * 509 ids of 2 bytes. Read a larger record from its box.
 *
 * The budgets are upper bounds for the worst layout of the records that a
 * call touches. `ensureBudget` buys only what the call lacks, so `remove`
 * and `drop` work in steps and top up before each: they pay for what they
 * use and not for the worst case of the whole call.
 */
export class OrderedList extends Contract {
  /**
   * Buys the opcode budget of a call that takes a run of records: `base`
   * and `perRecord` for each record of the run. Counting the records costs
   * budget too, so the count tops it up as it goes.
   */
  private budgetFor(records: bytes, base: uint64, perRecord: uint64): void {
    let n: uint64 = 0;
    let at: uint64 = 0;
    while (at + 2 <= records.length) {
      if (n % 16 === 0) ensureBudget(700, OpUpFeeSource.GroupCredit);
      at += 2 + op.extractUint16(records, at);
      n += 1;
    }
    ensureBudget(base + perRecord * n, OpUpFeeSource.GroupCredit);
  }

  private header(name: string): Header {
    ensureBudget(400, OpUpFeeSource.GroupCredit);
    return readHeader(Global.currentApplicationId.id, name);
  }

  /** The opcodes of one walk of the page directory of a list. */
  private walk(name: string): uint64 {
    return PER_PAGE * this.header(name).pageCount;
  }

  /**
   * The opcodes to change one record of a slot box at the most: the end
   * offsets of the records after it move, 32 of them at a time.
   */
  private perSlot(h: Header): uint64 {
    return 400 + (5 * h.slotsPerBox) / 2;
  }

  /** Create the empty list `name`. */
  @abimethod()
  create(
    name: string,
    size_hint: uint64,
    id_width: uint64,
    record_type: string,
  ): void {
    list.create(name, size_hint, id_width, record_type);
  }

  /**
   * Insert a run of records before position `pos`; returns their ids. The
   * first records take the free ids of `reuse`.
   */
  @abimethod()
  insert(name: string, pos: uint64, records: bytes, reuse: bytes): bytes {
    const h = this.header(name);
    const reused: uint64 = reuse.length / h.idWidth;
    this.budgetFor(
      records,
      1400 + PER_PAGE * h.pageCount + reused * this.perSlot(h),
      165,
    );
    return list.insert(name, pos, records, reuse);
  }

  /** Remove the `n` records from position `pos` on; returns the new count. */
  @abimethod()
  remove(name: string, pos: uint64, n: uint64): uint64 {
    const app = Global.currentApplicationId.id;
    const h = this.header(name);
    ensureBudget(1800 + PER_PAGE * h.pageCount, OpUpFeeSource.GroupCredit);
    const ids = unlink(app, name, pos, n);
    // The slots are freed a few ids at a time, with a top-up before each
    // step for ids that are scattered over their slot boxes.
    const step: uint64 = FREE_STEP * h.idWidth;
    let at: uint64 = 0;
    while (at < ids.length) {
      let end: uint64 = at + step;
      if (end > ids.length) end = ids.length;
      ensureBudget(
        600 + ((end - at) / h.idWidth) * this.perSlot(h),
        OpUpFeeSource.GroupCredit,
      );
      release(app, name, op.substring(ids, at, end));
      at = end;
    }
    return h.count - n;
  }

  /**
   * Remove the record of `id`, which the caller says is at position `pos`.
   * Fails with `ERR:HINT` when another record is there.
   */
  @abimethod({ name: "remove_id" })
  removeId(name: string, id: uint64, pos: uint64): uint64 {
    const h = this.header(name);
    ensureBudget(
      1800 + 2 * PER_PAGE * h.pageCount + this.perSlot(h),
      OpUpFeeSource.GroupCredit,
    );
    assert(list.idAt(name, pos) === id, "ERR:HINT");
    return list.remove(name, pos, 1);
  }

  /** Move the `n` records from `from` on, so that the first ends at `to`. */
  @abimethod()
  move(name: string, from: uint64, to: uint64, n: uint64): void {
    ensureBudget(2400 + 2 * this.walk(name), OpUpFeeSource.GroupCredit);
    list.move(name, from, to, n);
  }

  /** Write the record of a live id; its length may change. */
  @abimethod()
  set(name: string, id: uint64, record: bytes): void {
    ensureBudget(
      600 + this.perSlot(this.header(name)),
      OpUpFeeSource.GroupCredit,
    );
    list.set(name, id, record);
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
      // A slot box of many small records with spilled ones among them is
      // the worst case: its table is read entry by entry.
      ensureBudget(1200 + 2000 * boxes, OpUpFeeSource.GroupCredit);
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

  /** The number of live records. */
  @abimethod({ readonly: true })
  count(name: string): uint64 {
    return list.count(name);
  }

  /** The record of a live id. */
  @abimethod({ readonly: true })
  get(name: string, id: uint64): bytes {
    return list.get(name, id);
  }

  /** The id of the record at a position. */
  @abimethod({ name: "id_at", readonly: true })
  idAt(name: string, pos: uint64): uint64 {
    ensureBudget(400 + this.walk(name), OpUpFeeSource.GroupCredit);
    return list.idAt(name, pos);
  }

  /** The record at a position. */
  @abimethod({ name: "get_at", readonly: true })
  getAt(name: string, pos: uint64): bytes {
    ensureBudget(600 + this.walk(name), OpUpFeeSource.GroupCredit);
    return list.getAt(name, pos);
  }

  /** The lowest free id of a slot box, or the first fresh id. */
  @abimethod({ name: "first_free", readonly: true })
  firstFree(name: string, slot_box: uint64): uint64 {
    // The table of the slot box is read one entry at a time.
    ensureBudget(
      600 + 14 * this.header(name).slotsPerBox,
      OpUpFeeSource.GroupCredit,
    );
    return list.firstFree(name, slot_box);
  }

  /**
   * Switch the family box access of this app on or off. While it is on,
   * every app of the same creator can read and write every box of this
   * app, lists or not, so the
   * janitor works between a call that switches it on and one that switches
   * it off, in one group. Only the creator may call it.
   */
  @abimethod({ name: "set_family_access" })
  setFamilyAccess(on: boolean): void {
    assert(Txn.sender === Global.creatorAddress, "ERR:AUTH");
    op.AppParamsSet.appFamilyBoxAccess(on);
  }

  /** Does nothing: a call of it carries box references for its group. */
  @abimethod()
  noop(): void {}
}
