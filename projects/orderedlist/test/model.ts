import type { ListState } from "../clients/layout.js";

const same = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/**
 * What a list should hold: the records in order, each with the id that the
 * contract gave it. The model does not choose ids; it takes those that the
 * calls return.
 */
export class ListModel {
  items: Array<{ id: number; record: Uint8Array }> = [];

  get count() {
    return this.items.length;
  }

  insert(pos: number, records: readonly Uint8Array[], ids: readonly number[]) {
    if (ids.length !== records.length) {
      throw new Error(`${ids.length} ids for ${records.length} records`);
    }
    for (const id of ids) {
      if (this.items.some((item) => item.id === id)) {
        throw new Error(`id ${id} was issued while it is live`);
      }
    }
    this.items.splice(
      pos,
      0,
      ...records.map((record, i) => ({ id: ids[i], record })),
    );
  }

  /** Removes `n` records from `pos` on and returns their ids. */
  remove(pos: number, n: number): number[] {
    return this.items.splice(pos, n).map((item) => item.id);
  }

  /** Moves `n` records from `from`, so that the first ends at `to`. */
  move(from: number, to: number, n: number) {
    this.items.splice(to, 0, ...this.items.splice(from, n));
  }

  set(id: number, record: Uint8Array) {
    const item = this.items.find((other) => other.id === id);
    if (!item) throw new Error(`id ${id} is not live in the model`);
    item.record = record;
  }

  /** Throws unless the boxes of the list hold what the model holds. */
  verify(state: ListState | undefined): ListState {
    if (!state) throw new Error("the list has no boxes");
    const ids = this.items.map((item) => item.id);
    if (state.header.count !== ids.length) {
      throw new Error(`count ${state.header.count}, model ${ids.length}`);
    }
    if (state.order.join() !== ids.join()) {
      throw new Error(`order ${state.order.join()}, model ${ids.join()}`);
    }
    for (const { id, record } of this.items) {
      const stored = state.records.get(id);
      if (!stored || !same(stored, record)) {
        throw new Error(`the record of id ${id} differs from the model`);
      }
    }
    return state;
  }
}
