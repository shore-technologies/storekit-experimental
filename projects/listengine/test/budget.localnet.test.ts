/**
 * The opcode budget of the calls of the ListEngine contract, on a LocalNet
 * (algod 4001, KMD 4002):
 *
 *   npx vitest run test/budget.localnet.test.ts
 *
 * It is the budget test of StoreKit's Crate contract
 * (`packages/core/src/Crate.budget.localnet.test.ts`), on this contract.
 *
 * A call buys the opcodes that it needs beyond its own 700, at checks
 * along the way. A check guarantees a budget; the code up to the next check
 * spends some of it. If a stretch can spend more than is guaranteed, the
 * call fails for some standing of the budget, although the same call passes
 * for another. A test that only sends calls finds that by luck.
 *
 * So this test simulates calls and reads their execution traces. For every
 * stretch between two checks it compares what the earlier check guarantees
 * with what the stretch spends, whatever the budget was in that run.
 */
import algosdk from "algosdk";
import { describe, expect, test } from "vitest";
import { EngineBuilder, encodeIds, readEngineList } from "../clients/layout.js";
import type { EngineList, EngineOp } from "../clients/layout.js";
import { APP_SPEC } from "../clients/listengine/index.js";
import { sendCall } from "./harness.js";
import { createLocalnet, deploy } from "./localnet.js";

/**
 * Opcodes that a check takes, after it reads the budget, until the budget
 * that it buys arrives: `>`, `bz`, 13 to build the inner transaction, `b`,
 * `itxn_submit`.
 */
const TO_BUY = 17;
/**
 * What a check that passes leaves beyond what it was asked for: it asks for
 * 10 more itself and takes 3 opcodes to return.
 */
const KEPT = 10 - 3;
/** Opcodes that the name of a box takes for each further digit of its number. */
const DIGIT = 19;
/**
 * The lists of this test have box numbers of one digit. What the stretch
 * after a check may take more with the longest numbers: ten digits for a
 * slot box, five for a page. A check that is not listed is followed by no
 * name.
 */
const LONGER: Record<string, number> = {
  // A call builds at most one name before its first check.
  start: 9 * DIGIT,
  // A splice builds the name of its page, and of a fresh page.
  BUDGET_SPLICE: 2 * 4 * DIGIT,
  BUDGET_HEAD: 9 * DIGIT,
  BUDGET_DROP_PAGE: 4 * DIGIT,
  BUDGET_DROP_SLOTS: 9 * DIGIT,
  BUDGET_RUN: 0,
  BUDGET_CUT: 0,
  leaveBudget: 0,
};

const encoder = new TextEncoder();
const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => from + i);
const record = (size: number, value: number) => {
  const bytes = new Uint8Array(size);
  new DataView(bytes.buffer).setUint32(size - 4, value + 1);
  return bytes;
};
const join = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const records = (size: number, ids: number[]) =>
  ids.map((id) => record(size, id));

describe("the opcode budget of the calls of the ListEngine contract on LocalNet", () => {
  test(
    "no stretch between two budget checks can spend more than is guaranteed",
    { timeout: 900_000 },
    async () => {
      const localnet = createLocalnet();
      const { algod } = localnet;
      const { client, appId, creator } = await deploy(localnet, 40_000_000n);

      // --- Where the checks of the program are ---------------------------
      const teal = Buffer.from(APP_SPEC.source!.approval, "base64").toString();
      const lines = teal.split("\n");
      const compiled = await algod.compile(teal).sourcemap(true).do();
      const program = Buffer.from(compiled.result, "base64");
      // The traces are of this program: its line for each pc is known.
      const deployed = (await algod.getApplicationByID(appId).do()).params
        ?.approvalProgram;
      expect(deployed && Buffer.from(deployed).equals(program)).toBe(true);
      const raw = Object.fromEntries(
        (compiled.sourcemap as unknown as { data: Map<string, unknown> }).data,
      ) as {
        version: bigint;
        sources: string[];
        names: string[];
        mappings: string;
      };
      const map = new algosdk.ProgramSourceMap({
        ...raw,
        version: Number(raw.version),
      });
      const lineOf = (pc: number) => map.getLocationForPc(pc)?.line ?? -1;
      const pcOfLine = (line: number) => {
        for (let pc = 0; pc < program.length; pc++) {
          if (lineOf(pc) === line) return pc;
        }
        throw new Error(`no opcode on line ${line} of the program`);
      };
      const after = (from: number, text: string) => {
        const line = lines.findIndex((l, i) => i > from && l.trim() === text);
        if (line < 0) throw new Error(`the budget check has no "${text}"`);
        return line;
      };
      const label = lines.findIndex((l) => l.startsWith("ensure_budget:"));
      expect(label).toBeGreaterThan(0);
      // The check takes what it is asked for, reads the budget and returns.
      const pcAsked = pcOfLine(after(label, "frame_dig -2"));
      const readLine = after(label, "global OpcodeBudget");
      const pcRead = pcOfLine(readLine);
      const pcReturn = pcOfLine(after(readLine, "retsub"));
      /** The constant that a check is called with, from the source in the comments. */
      const siteOf = (pc: number) => {
        for (let i = lineOf(pc); i >= 0 && i > lineOf(pc) - 60; i--) {
          const found = /^\s*\/\/.*?(BUDGET_[A-Z_]+|700 \*)/.exec(lines[i]);
          if (!found) continue;
          if (found[1] === "700 *") return "leaveBudget";
          return found[1] === "BUDGET_PUT" || found[1] === "BUDGET_FREE"
            ? "BUDGET_RUN"
            : found[1];
        }
        return "unknown";
      };

      // --- Simulate a plan, read its traces -------------------------------
      const methods = new Map(
        APP_SPEC.methods.map((method) => [
          method.name,
          new algosdk.ABIMethod({
            name: method.name,
            args: method.args.map(({ type, name }) => ({ type, name })),
            returns: { type: method.returns.type },
          }),
        ]),
      );
      const argsOf = (op: EngineOp): [string, algosdk.ABIValue[]] => {
        switch (op.kind) {
          case "create":
            return [
              "create",
              [op.stem, op.itemSize, op.recordSize, op.recordType],
            ];
          case "insert":
            return [
              "insert",
              [op.stem, op.page, op.fresh, op.offset, op.items, op.records],
            ];
          case "remove":
            return ["remove", [op.stem, op.page, op.offset, op.n, op.ids]];
          case "set":
            return ["set", [op.stem, op.page, op.at, op.data]];
          case "move":
            return [
              "move",
              [
                op.stem,
                op.fromPage,
                op.fromOffset,
                op.n,
                op.toPage,
                op.toFresh,
                op.toOffset,
              ],
            ];
          default:
            return ["drop", [op.stem, op.maxBoxes]];
        }
      };

      const seen = new Set<string>();
      const problems: string[] = [];
      // The stretch that came closest to what it was guaranteed.
      let tightest = { margin: Infinity, stretch: "" };
      let simulated = 0;
      let nonce = 0;
      /** Simulate the calls of a plan as one group, in order. */
      const check = async (what: string, plan: EngineOp[]) => {
        // A group takes 16 transactions.
        const ops = plan.slice(0, 16);
        if (ops.length === 0) return;
        const params = await algod.getTransactionParams().do();
        const atc = new algosdk.AtomicTransactionComposer();
        for (const op of ops) {
          const [name, methodArgs] = argsOf(op);
          atc.addMethodCall({
            appID: appId,
            method: methods.get(name)!,
            methodArgs,
            sender: creator.address,
            // The fee is never the limit: a group buys at most 256 inner
            // transactions.
            suggestedParams: { ...params, flatFee: true, fee: 300_000n },
            signer: algosdk.makeEmptyTransactionSigner(),
            note: encoder.encode(`budget:${nonce++}`),
          });
        }
        const { simulateResponse } = await atc.simulate(
          algod,
          new algosdk.modelsv2.SimulateRequest({
            txnGroups: [],
            allowEmptySignatures: true,
            allowUnnamedResources: true,
            execTraceConfig: new algosdk.modelsv2.SimulateTraceConfig({
              enable: true,
              stackChange: true,
            }),
          }),
        );
        simulated += 1;
        const [group] = simulateResponse.txnGroups;
        if (group.failureMessage) {
          problems.push(
            `${what}: rejected: ${group.failureMessage.slice(0, 160)}`,
          );
        }
        const stretch = (
          from: { site: string; guaranteed: number },
          to: string,
          spent: number,
          reserve: number,
        ) => {
          seen.add(from.site);
          const longer = LONGER[from.site];
          const margin =
            from.guaranteed - spent - reserve - (longer ?? 9 * DIGIT);
          if (margin < tightest.margin) {
            tightest = { margin, stretch: `${from.site} -> ${to}` };
          }
          if (longer === undefined || margin < 0) {
            problems.push(
              `${what}: ${from.site} -> ${to} spends ${spent}` +
                ` of ${from.guaranteed} (margin ${margin})`,
            );
          }
        };
        group.txnResults.forEach((result, index) => {
          const trace = result.execTrace?.approvalProgramTrace ?? [];
          const inner = result.execTrace?.innerTrace ?? [];
          if (trace.length === 0) return;
          let consumed = 0;
          // Spent since the last check returned, or since the call began.
          let spent = 0;
          // Every call begins with its own 700 opcodes: the list call
          // before it in the group left them (`leaveBudget`).
          let from = { site: "start", guaranteed: 700 };
          let asked = { site: "unknown", required: 0 };
          let checking = false;
          trace.forEach((unit, i) => {
            const pc = Number(unit.pc);
            consumed += 1;
            spent += 1;
            for (const j of unit.spawnedInners ?? []) {
              consumed += inner[Number(j)]?.approvalProgramTrace?.length ?? 1;
            }
            if (pc === pcAsked) {
              // Two opcodes back is the call of the check.
              asked = {
                site: siteOf(Number(trace[i - 2].pc)),
                required: Number(unit.stackAdditions?.[0]?.uint ?? 0),
              };
            } else if (pc === pcRead && !checking) {
              // What is left at the first read must still buy budget.
              checking = true;
              stretch(from, asked.site, spent, TO_BUY);
            } else if (pc === pcReturn) {
              checking = false;
              spent = 0;
              from = { site: asked.site, guaranteed: asked.required + KEPT };
            }
          });
          const done =
            !group.failureMessage ||
            index < Number(group.failedAt?.[0] ?? Infinity);
          if (!done) return;
          stretch(from, "the end of the call", spent, 0);
          // Every opcode of these calls costs 1, as the count assumes.
          expect(consumed).toBe(Number(result.appBudgetConsumed ?? 0));
          if (consumed > ops[index].cost) {
            problems.push(
              `${what}: ${ops[index].kind} uses ${consumed} opcodes,` +
                ` engineCallCost allows ${ops[index].cost}`,
            );
          }
        });
      };

      // --- The lists ------------------------------------------------------
      const plan = (
        stem: string,
        list: EngineList | null,
        edit: (builder: EngineBuilder) => void,
      ) => {
        const builder = new EngineBuilder(stem, list);
        edit(builder);
        return builder.ops;
      };
      /** Send the calls of an edit and read the list again. */
      const apply = async (
        stem: string,
        list: EngineList | null,
        edit: (builder: EngineBuilder) => void,
      ) => {
        for (const op of plan(stem, list, edit)) {
          await sendCall(client, algod, creator, stem, op);
        }
        return (await readEngineList(algod, appId, stem))!;
      };
      const all = range(0, 62);

      // A slot list of two slot boxes: 31 records of 64 bytes fill one.
      const slots = "p_slots";
      let slotList = await apply(slots, null, (b) => {
        b.create(0, 64, "byte[64]");
        b.putSlots(all, records(64, all));
      });
      expect(slotList.perBox).toBe(31);
      // Freeing a tail cuts the free slots from the end of a box, and
      // starts the next run right after: the engine once failed for k = 6 and 16.
      for (const k of all) {
        await check(
          `slot list, free ${k}..61`,
          plan(slots, slotList, (b) => b.freeSlots(range(k, 62))),
        );
      }
      for (const k of range(0, 12)) {
        const ids = range(0, 14).map((i) => k + 2 * i);
        await check(
          `slot list, free every other slot from ${k}`,
          plan(slots, slotList, (b) => b.freeSlots(ids)),
        );
      }
      const holes = [...range(5, 10), 20, 22, 24, ...range(40, 51)];
      slotList = await apply(slots, slotList, (b) => b.freeSlots(holes));
      for (const n of range(1, holes.length + 1)) {
        const ids = holes.slice(0, n);
        await check(
          `slot list, put the first ${n} holes`,
          plan(slots, slotList, (b) => b.putSlots(ids, records(64, ids))),
        );
      }
      for (const n of [1, 5, 31, 40]) {
        const ids = range(62, 62 + n);
        await check(
          `slot list, append ${n}`,
          plan(slots, slotList, (b) => b.putSlots(ids, records(64, ids))),
        );
      }
      await check(
        "slot list, set",
        plan(slots, slotList, (b) => b.setSlot(1, record(64, 9))),
      );

      // An ordered list, its ids out of order after moves.
      const ordered = "q_ordered";
      let orderedList = await apply(ordered, null, (b) => {
        b.create(2, 64, "byte[64]");
        b.insertItems(0, encodeIds(all, 2), join(records(64, all)));
      });
      for (let i = 3; i < 62; i += 6) {
        orderedList = await apply(ordered, orderedList, (b) =>
          b.moveItem(i, (i * 7) % 20),
        );
      }
      for (const n of [1, 5, 25, 62]) {
        for (let at = 0; at + n <= 62; at += 7) {
          await check(
            `ordered list, remove ${n} at ${at}`,
            plan(ordered, orderedList, (b) => b.removeItems(at, n)),
          );
        }
      }
      for (const n of [1, 5, 31]) {
        const ids = range(62, 62 + n);
        for (let at = 0; at <= 62; at += 15) {
          await check(
            `ordered list, insert ${n} at ${at}`,
            plan(ordered, orderedList, (b) =>
              b.insertItems(at, encodeIds(ids, 2), join(records(64, ids))),
            ),
          );
        }
      }
      for (const [from, to] of [
        [0, 61],
        [61, 0],
        [10, 30],
        [40, 17],
      ]) {
        await check(
          `ordered list, move ${from} to ${to}`,
          plan(ordered, orderedList, (b) => b.moveItem(from, to)),
        );
      }

      // A dense list of three pages and a blob of four: only splices.
      const dense = "s_dense";
      const denseList = await apply(dense, null, (b) => {
        b.create(16, 0, "byte[16]");
        b.insertItems(0, join(records(16, range(0, 300))));
      });
      for (let at = 0; at <= 300; at += 60) {
        for (const n of [1, 118]) {
          await check(
            `dense list, insert ${n} at ${at}`,
            plan(dense, denseList, (b) =>
              b.insertItems(at, join(records(16, range(0, n)))),
            ),
          );
        }
      }
      for (const [at, n] of [
        [0, 1],
        [100, 150],
        [0, 300],
      ]) {
        await check(
          `dense list, remove ${n} at ${at}`,
          plan(dense, denseList, (b) => {
            b.removeItems(at, n);
            if (n < 300) b.mergePages();
          }),
        );
      }
      await check(
        "dense list, set",
        plan(dense, denseList, (b) =>
          b.setItems(110, join(records(16, range(0, 20)))),
        ),
      );
      const blob = "b_blob";
      const blobList = await apply(blob, null, (b) => {
        b.create(1, 0, "byte");
        b.insertItems(0, new Uint8Array(6000).fill(7));
      });
      await check(
        "blob, insert 4,000 bytes",
        plan(blob, blobList, (b) =>
          b.insertItems(577, new Uint8Array(4000).fill(9)),
        ),
      );
      await check(
        "blob, remove 3,000 bytes",
        plan(blob, blobList, (b) => {
          b.removeItems(811, 3000);
          b.mergePages();
        }),
      );

      // Creating and dropping.
      await check(
        "create",
        plan("s_new", null, (b) => b.create(16, 0, "byte[16]")),
      );
      const lists: Array<[string, EngineList]> = [
        [slots, slotList],
        [ordered, orderedList],
        [dense, denseList],
        [blob, blobList],
      ];
      for (const [stem, list] of lists) {
        await check(
          `drop of ${stem}`,
          plan(stem, list, (b) => b.drop()),
        );
      }

      expect(problems).toEqual([]);
      // The traces were read: every kind of check was found in them.
      expect([...seen].sort()).toEqual(Object.keys(LONGER).sort());
      expect(simulated).toBeGreaterThan(150);
      console.log(
        `${simulated} plans simulated, none rejected; the smallest margin` +
          ` at the longest box numbers is ${tightest.margin} opcodes` +
          ` (${tightest.stretch})`,
      );

      // --- Leave nothing behind ------------------------------------------
      for (const [stem, list] of lists) {
        for (const op of plan(stem, list, (b) => b.drop())) {
          await sendCall(client, algod, creator, stem, op);
        }
        expect(await readEngineList(algod, appId, stem)).toBeNull();
      }
      expect((await algod.getApplicationBoxes(appId).do()).boxes).toEqual([]);
    },
  );
});
