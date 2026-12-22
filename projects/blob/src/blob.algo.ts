import {
  abimethod,
  Contract,
  ensureBudget,
  OpUpFeeSource,
} from "@algorandfoundation/algorand-typescript";
import type { bytes, uint64 } from "@algorandfoundation/algorand-typescript";
import * as blob from "./index.algo";

/** Boxes that `truncate` and `drop` take between two top-ups of the budget. */
const STEP: uint64 = 8;

/**
 * Blobs on Algorand
 *
 * A host for BlobStorage: every method is the library function of the same
 * name, with the opcode budget that it needs. The blobs are the boxes
 * `b_<name>.meta` and `b_<name>[n]` of this app.
 *
 * Anyone may call it. A contract that owns its blobs imports the functions
 * instead and guards them itself.
 *
 * Two limits are those of an app call and not of the library. An argument
 * is at most 4,096 bytes with its two ABI length bytes, and the arguments
 * of a call 16,384 bytes together, so `append_many` takes four parts in a
 * call. A return value is a log, and the logs of a call hold 1,024 bytes,
 * so `read` returns at most 1,018 bytes; read more from the boxes.
 */
export class Blob extends Contract {
  /** Buys the budget to write `size` bytes: they span chunks of the blob. */
  private budgetFor(name: string, size: uint64): void {
    ensureBudget(400, OpUpFeeSource.GroupCredit);
    // A call cannot name more than 128 boxes.
    let chunks: uint64 = size / blob.chunkSize(name) + 2;
    if (chunks > 130) chunks = 130;
    ensureBudget(500 + 200 * chunks, OpUpFeeSource.GroupCredit);
  }

  /** Create the empty blob `name`, in chunks of `chunk_size` bytes. */
  @abimethod()
  create(name: string, chunk_size: uint64): void {
    blob.create(name, chunk_size);
  }

  /** Append bytes at the end; returns the new length. */
  @abimethod()
  append(name: string, data: bytes): uint64 {
    this.budgetFor(name, data.length);
    return blob.append(name, data);
  }

  /**
   * Append four parts at the end, one after the other; returns the new
   * length. A part may be empty.
   */
  @abimethod({ name: "append_many" })
  appendMany(
    name: string,
    part1: bytes,
    part2: bytes,
    part3: bytes,
    part4: bytes,
  ): uint64 {
    this.budgetFor(name, part1.length);
    blob.append(name, part1);
    this.budgetFor(name, part2.length);
    blob.append(name, part2);
    this.budgetFor(name, part3.length);
    blob.append(name, part3);
    this.budgetFor(name, part4.length);
    return blob.append(name, part4);
  }

  /** Overwrite bytes from `offset` on, within the length of the blob. */
  @abimethod()
  write(name: string, offset: uint64, data: bytes): void {
    this.budgetFor(name, data.length);
    blob.write(name, offset, data);
  }

  /**
   * Shorten the blob to `length` bytes, `max_boxes` chunks at most in a
   * call; returns the length that it has reached.
   */
  @abimethod()
  truncate(name: string, length: uint64, max_boxes: uint64): uint64 {
    let left: uint64 = max_boxes;
    let now: uint64 = blob.length(name);
    while (left > 0 && now > length) {
      const boxes: uint64 = left > STEP ? STEP : left;
      ensureBudget(700 + 150 * boxes, OpUpFeeSource.GroupCredit);
      now = blob.truncate(name, length, boxes);
      left -= boxes;
    }
    // A length past the end of the blob fails in the library.
    if (now < length) return blob.truncate(name, length, 0);
    return now;
  }

  /**
   * Delete the blob, `max_boxes` boxes at most in a call; returns 0 when it
   * is gone.
   */
  @abimethod()
  drop(name: string, max_boxes: uint64): uint64 {
    let left: uint64 = max_boxes;
    let rest: uint64 = 1;
    while (rest > 0) {
      const boxes: uint64 = left > STEP ? STEP : left;
      ensureBudget(700 + 150 * boxes, OpUpFeeSource.GroupCredit);
      rest = blob.drop(name, boxes);
      left -= boxes;
      if (left === 0) break;
    }
    return rest;
  }

  @abimethod({ readonly: true })
  exists(name: string): boolean {
    return blob.exists(name);
  }

  /** The number of bytes of the blob. */
  @abimethod({ readonly: true })
  length(name: string): uint64 {
    return blob.length(name);
  }

  /** The `length` bytes from `offset` on. */
  @abimethod({ readonly: true })
  read(name: string, offset: uint64, length: uint64): bytes {
    this.budgetFor(name, length);
    return blob.read(name, offset, length);
  }

  /** Does nothing: a call of it carries box references for its group. */
  @abimethod()
  noop(): void {}
}
