import {
  abimethod,
  Bytes,
  Contract,
  ensureBudget,
  Global,
  OpUpFeeSource,
  Txn,
} from "@algorandfoundation/algorand-typescript";
import type { bytes, uint64 } from "@algorandfoundation/algorand-typescript";
import * as engine from "./index.algo";

/**
 * Lists on Algorand
 *
 * A host for the list engine: every method is the library function of the
 * same name. The lists are the boxes `<name>.meta`, `<name>[n]` and
 * `<name>.slots[n]` of this app.
 *
 * Anyone may call it. A contract that owns its lists imports the functions
 * instead and guards them itself.
 *
 * The library buys the opcode budget of its own loops. What this contract
 * adds is the budget of the calls that come after it in its group.
 */
export class ListEngine extends Contract {
  /**
   * Leaves every later transaction of the group the opcode budget that it
   * brought. The budget of a group is one pool: a call that needs more than
   * its own 700 opcodes buys more, but only once the pool is low, so it
   * first spends what the later calls of the group brought. Those calls do
   * not all buy budget, and would fail. A call that used less than it
   * brought buys nothing here.
   *
   * The call itself still has to return, which takes up to 9 opcodes: the
   * last 20 are for that.
   */
  private leaveBudget(): void {
    ensureBudget(
      700 * (Global.groupSize - Txn.groupIndex - 1) + 20,
      OpUpFeeSource.GroupCredit,
    );
  }

  /**
   * Create the empty list `name`. `item_size` is the width of an item of
   * its sequence and `record_size` the size of a record of its slot store;
   * one of the two may be 0. `record_type` is the ARC-4 type of a record,
   * kept for readers.
   */
  @abimethod()
  create(
    name: string,
    item_size: uint64,
    record_size: uint64,
    record_type: string,
  ): void {
    engine.create(Bytes(name), item_size, record_size, Bytes(record_type));
    this.leaveBudget();
  }

  /**
   * Add to the list `name`. With a sequence, `items` go to `offset` of
   * page `page` of the directory; with `fresh`, a new page is first put at
   * that place. With a slot store, `items` are slot ids and `records` the
   * records that they get.
   */
  @abimethod()
  insert(
    name: string,
    page: uint64,
    fresh: boolean,
    offset: uint64,
    items: bytes,
    records: bytes,
  ): void {
    engine.insert(Bytes(name), page, fresh, offset, items, records);
    this.leaveBudget();
  }

  /**
   * Remove from the list `name`. With a sequence: `n` items at `offset` of
   * page `page`, and the slots that they name. Without one: the slots named
   * by `ids`.
   */
  @abimethod()
  remove(
    name: string,
    page: uint64,
    offset: uint64,
    n: uint64,
    ids: bytes,
  ): void {
    engine.remove(Bytes(name), page, offset, n, ids);
    this.leaveBudget();
  }

  /**
   * Overwrite in the list `name`. With a slot store: the record of the live
   * slot `at`. Without one: the items at `at` of page `page`.
   */
  @abimethod()
  set(name: string, page: uint64, at: uint64, data: bytes): void {
    engine.set(Bytes(name), page, at, data);
    this.leaveBudget();
  }

  /**
   * Move `n` items of the sequence of the list `name`. The target is named
   * as the directory is once the items are taken out.
   */
  @abimethod()
  move(
    name: string,
    from_page: uint64,
    from_offset: uint64,
    n: uint64,
    to_page: uint64,
    to_fresh: boolean,
    to_offset: uint64,
  ): void {
    engine.move(
      Bytes(name),
      from_page,
      from_offset,
      n,
      to_page,
      to_fresh,
      to_offset,
    );
    this.leaveBudget();
  }

  /**
   * Delete up to `max_boxes` boxes of the list `name`, the meta box last.
   * Returns 1 while boxes are left; call again until it returns 0.
   */
  @abimethod()
  drop(name: string, max_boxes: uint64): uint64 {
    const left = engine.drop(Bytes(name), max_boxes);
    this.leaveBudget();
    return left;
  }
}
