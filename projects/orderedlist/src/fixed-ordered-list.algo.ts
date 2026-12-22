import {
  abimethod,
  assert,
  Contract,
  ensureBudget,
  Global,
  op,
  OpUpFeeSource,
  Txn,
  Uint64,
} from "@algorandfoundation/algorand-typescript";
import type { bytes, uint64 } from "@algorandfoundation/algorand-typescript";
import { idAt as orderIdAt } from "./order.algo";
import { readHeader } from "./order.algo";
import type { Header } from "./order.algo";
import * as list from "./fixed.algo";
import * as fixed from "./fixed-core.algo";

const PER_PAGE: uint64 = 28;
const FREE_STEP: uint64 = 16;
const DROP_STEP: uint64 = 4;
const INSERT_BASE: uint64 = 1000;
const INSERT_OPS: uint64 = 20;
const REUSE_OPS: uint64 = Uint64(300);

/**
 * FixedOrderedList on Algorand
 *
 * A host for the fixed-size OrderedList entry point. Records are raw bytes
 * of one fixed size, stored in bitmap slot boxes; the order index is shared
 * with the variable-size layout.
 */
export class FixedOrderedList extends Contract {
  private header(name: string): Header {
    ensureBudget(400, OpUpFeeSource.GroupCredit);
    return readHeader(Global.currentApplicationId.id, name);
  }

  @abimethod()
  create(
    name: string,
    record_size: uint64,
    id_width: uint64,
    record_type: string,
  ): void {
    list.create(name, record_size, id_width, record_type);
  }

  @abimethod()
  insert(name: string, pos: uint64, records: bytes, reuse: bytes): bytes {
    const h = this.header(name);
    const n: uint64 = records.length / h.recordSize;
    const reused: uint64 = reuse.length / h.idWidth;
    ensureBudget(
      INSERT_BASE +
        PER_PAGE * h.pageCount +
        INSERT_OPS * n +
        REUSE_OPS * reused,
      OpUpFeeSource.GroupCredit,
    );
    return list.insert(name, pos, records, reuse);
  }

  @abimethod({ readonly: true })
  get(name: string, id: uint64): bytes {
    ensureBudget(600, OpUpFeeSource.GroupCredit);
    return list.get(name, id);
  }

  @abimethod()
  remove(name: string, pos: uint64, n: uint64): uint64 {
    const app = Global.currentApplicationId.id;
    const h = this.header(name);
    ensureBudget(2000 + PER_PAGE * h.pageCount, OpUpFeeSource.GroupCredit);
    const ids = fixed.unlink(app, name, pos, n);
    const step: uint64 = FREE_STEP * h.idWidth;
    let at: uint64 = 0;
    while (at < ids.length) {
      let end: uint64 = at + step;
      if (end > ids.length) end = ids.length;
      const slots: uint64 = (end - at) / h.idWidth;
      ensureBudget(800 + 400 * slots, OpUpFeeSource.GroupCredit);
      fixed.release(app, name, op.substring(ids, at, end));
      at = end;
    }
    return h.count - n;
  }

  @abimethod({ name: "remove_id" })
  removeId(name: string, id: uint64, pos: uint64): uint64 {
    const app = Global.currentApplicationId.id;
    const h = this.header(name);
    ensureBudget(
      1600 + 2 * PER_PAGE * h.pageCount + 300,
      OpUpFeeSource.GroupCredit,
    );
    assert(orderIdAt(app, name, pos) === id, "ERR:HINT");
    const ids = fixed.unlink(app, name, pos, 1);
    fixed.release(app, name, ids);
    return h.count - 1;
  }

  @abimethod()
  move(name: string, from: uint64, to: uint64, n: uint64): void {
    ensureBudget(2400 + 2 * PER_PAGE * this.header(name).pageCount);
    list.move(name, from, to, n);
  }

  @abimethod()
  set(name: string, id: uint64, record: bytes): void {
    ensureBudget(900, OpUpFeeSource.GroupCredit);
    list.set(name, id, record);
  }

  @abimethod({ name: "first_free", readonly: true })
  firstFree(name: string, slot_box: uint64): uint64 {
    const h = this.header(name);
    ensureBudget(500 + 16 * h.slotsPerBox, OpUpFeeSource.GroupCredit);
    return list.firstFree(name, slot_box);
  }

  @abimethod()
  drop(name: string, max_boxes: uint64): uint64 {
    let left: uint64 = max_boxes;
    let rest: uint64 = 1;
    while (rest > 0) {
      const boxes: uint64 = left > DROP_STEP ? DROP_STEP : left;
      ensureBudget(1200 + 500 * boxes, OpUpFeeSource.GroupCredit);
      rest = list.drop(name, boxes);
      left -= boxes;
      if (left === 0) break;
    }
    return rest;
  }

  @abimethod({ name: "id_at", readonly: true })
  idAt(name: string, pos: uint64): uint64 {
    ensureBudget(
      400 + PER_PAGE * this.header(name).pageCount,
      OpUpFeeSource.GroupCredit,
    );
    return list.idAt(name, pos);
  }

  @abimethod({ name: "get_at", readonly: true })
  getAt(name: string, pos: uint64): bytes {
    ensureBudget(
      700 + PER_PAGE * this.header(name).pageCount,
      OpUpFeeSource.GroupCredit,
    );
    return list.getAt(name, pos);
  }

  @abimethod({ readonly: true })
  count(name: string): uint64 {
    return list.count(name);
  }

  @abimethod({ readonly: true })
  exists(name: string): boolean {
    return list.exists(name);
  }

  @abimethod({ name: "set_family_access" })
  setFamilyAccess(on: boolean): void {
    assert(Txn.sender === Global.creatorAddress, "ERR:AUTH");
    op.AppParamsSet.appFamilyBoxAccess(on);
  }

  @abimethod()
  noop(): void {}
}
