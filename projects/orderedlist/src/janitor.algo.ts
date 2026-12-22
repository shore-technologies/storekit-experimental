import {
  abimethod,
  assert,
  Contract,
  ensureBudget,
  Global,
  OpUpFeeSource,
  Txn,
} from "@algorandfoundation/algorand-typescript";
import type { uint64 } from "@algorandfoundation/algorand-typescript";
import { readHeader } from "./order.algo";
import { compactOrder, trimSlots, unspill } from "./maintenance.algo";

/** Opcodes to pass one entry of the page directory. */
const PER_PAGE: uint64 = 16;

/**
 * The janitor of ordered lists
 *
 * Maintains the lists of another app, `app`, that has the same creator as
 * this one. It reaches the boxes of that app with the `app_box_*` opcodes,
 * which read and write only while that app has its family box access
 * switched on.
 * Only the creator may call it. The recommended group is: switch the access
 * on, the calls of the janitor, switch the access off.
 *
 * Every call leaves a valid list, and no call changes the id or the bytes
 * of a record.
 */
export class OrderedListJanitor extends Contract {
  private onlyCreator(): void {
    assert(Txn.sender === Global.creatorAddress, "ERR:AUTH");
  }

  /**
   * Pack the order index of a list, `max_pages` pages in a call. Start with
   * `from_page` 0 and call again with the index that it returns; 0 means
   * that the order is packed.
   */
  @abimethod({ name: "compact_order" })
  compactOrder(
    app: uint64,
    name: string,
    from_page: uint64,
    max_pages: uint64,
  ): uint64 {
    this.onlyCreator();
    ensureBudget(400, OpUpFeeSource.GroupCredit);
    // A page may look through the directory for the page that has its id,
    // and the last page looks through it once more.
    const perPage: uint64 =
      1400 + 2 * PER_PAGE * readHeader(app, name).pageCount;
    let from: uint64 = from_page;
    let left: uint64 = max_pages > 0 ? max_pages : 1;
    while (left > 0) {
      ensureBudget(perPage, OpUpFeeSource.GroupCredit);
      from = compactOrder(app, name, from, 1);
      if (from === 0) break;
      left -= 1;
    }
    return from;
  }

  /**
   * Lower the first fresh id of a list past the slot boxes at its end that
   * no longer exist, `max_boxes` of them in a call; returns the new value.
   */
  @abimethod({ name: "trim_slots" })
  trimSlots(app: uint64, name: string, max_boxes: uint64): uint64 {
    this.onlyCreator();
    ensureBudget(800 + 150 * max_boxes, OpUpFeeSource.GroupCredit);
    return trimSlots(app, name, max_boxes);
  }

  /**
   * Bring a spilled record back into its slot box; returns false when it
   * is not spilled or the slot box has no room for it.
   */
  @abimethod()
  unspill(app: uint64, name: string, id: uint64): boolean {
    this.onlyCreator();
    ensureBudget(400, OpUpFeeSource.GroupCredit);
    ensureBudget(
      1200 + (5 * readHeader(app, name).slotsPerBox) / 2,
      OpUpFeeSource.GroupCredit,
    );
    return unspill(app, name, id);
  }
}
