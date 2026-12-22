import type { ListState } from "../clients/layout.js";

const same = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/**
 * What a list should hold: its slots, each with the bytes that its data box
 * has and a deleted flag. A deleted slot keeps the bytes of its record, as
 * the data box does.
 */
export class ListModel {
  slots: Array<{ value: Uint8Array; deleted: boolean }> = [];

  constructor(readonly valuesPerBox: number) {}

  get high() {
    return this.slots.length;
  }

  get holes() {
    return this.slots.filter((slot) => slot.deleted).length;
  }

  /** The indexes of the live slots, and of the deleted ones. */
  indexes(deleted: boolean): number[] {
    return this.slots.flatMap((slot, i) =>
      slot.deleted === deleted ? [i] : [],
    );
  }

  append(records: readonly Uint8Array[]): number {
    for (const value of records) this.slots.push({ value, deleted: false });
    return this.high;
  }

  remove(index: number): number {
    this.live(index).deleted = true;
    return this.high - this.holes;
  }

  insert(slots: readonly number[], records: readonly Uint8Array[]) {
    slots.forEach((index, i) => {
      if (!this.slots[index]?.deleted) {
        throw new Error(`slot ${index} is not deleted in the model`);
      }
      this.slots[index] = { value: records[i], deleted: false };
    });
  }

  set(index: number, value: Uint8Array) {
    this.live(index).value = value;
  }

  /** Drops the deleted slots at the end, in `maxBoxes` data boxes at most. */
  trim(maxBoxes = Infinity): number {
    for (let left = maxBoxes; left > 0 && this.holes > 0; left--) {
      const n = Math.floor((this.high - 1) / this.valuesPerBox);
      const inBox = this.high - n * this.valuesPerBox;
      let run = 0;
      while (run < inBox && this.slots[this.high - 1 - run].deleted) run += 1;
      if (run === 0) break;
      this.slots.length -= run;
      if (run < inBox) break;
    }
    return this.high;
  }

  /** Fills the named deleted slots from the end; returns the moves. */
  compact(slots: readonly number[]): Array<[number, number]> {
    const moves: Array<[number, number]> = [];
    this.trim();
    for (const index of slots) {
      if (index >= this.high) continue;
      if (!this.slots[index].deleted) {
        throw new Error(`slot ${index} is not deleted in the model`);
      }
      const last = this.high - 1;
      this.slots[index] = this.slots[last];
      this.slots.length -= 1;
      moves.push([last, index]);
      this.trim();
    }
    return moves;
  }

  private live(index: number) {
    const slot = this.slots[index];
    if (!slot || slot.deleted) {
      throw new Error(`slot ${index} is not live in the model`);
    }
    return slot;
  }

  /** Throws unless the boxes of the list hold what the model holds. */
  verify(state: ListState | undefined): ListState {
    if (!state) throw new Error("the list has no boxes");
    if (state.header.high !== this.high) {
      throw new Error(`high ${state.header.high}, model ${this.high}`);
    }
    if (state.header.holes !== this.holes) {
      throw new Error(`holes ${state.header.holes}, model ${this.holes}`);
    }
    this.slots.forEach((slot, i) => {
      if (state.slots[i].deleted !== slot.deleted) {
        throw new Error(`the flag of slot ${i} differs from the model`);
      }
      if (!same(state.slots[i].value, slot.value)) {
        throw new Error(`the bytes of slot ${i} differ from the model`);
      }
    });
    return state;
  }
}
