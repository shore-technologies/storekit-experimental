/**
 * The SchemaHost contract on a LocalNet (algod 4001, KMD 4002):
 *
 *   npx vitest run test/schema.localnet.test.ts
 *
 * The layout hash, the schema documents, the version tags and the foreign
 * reads flag: what each call writes is read back from the chain, and each
 * assert of the library is met once with its message.
 */
import type { MethodParams } from "@algosdk/transaction-composer";
import { describe, expect, test } from "vitest";
import {
  boxNames,
  BYTES_PER_REFERENCE,
  chunks,
  CHUNK,
  concat,
  documentBox,
  exact,
  fieldBox,
  MAX_DOCUMENT,
  note,
  openHost,
  pattern,
  publish,
  readBox,
  references,
  REFERENCES_PER_CALL,
  sha256,
  tagBox,
} from "./harness.js";

const TIMEOUT = { timeout: 300_000 };
const NONE = new Uint8Array();
const encoder = new TextEncoder();
const hashOf = (byte: number) => new Uint8Array(32).fill(byte);

/** A schema document that fits in one chunk. */
const BEARS = encoder.encode(
  JSON.stringify({
    type: "object",
    properties: {
      bear: {
        type: "object",
        properties: {
          count: { type: "integer", format: "uint64" },
          species: { type: "string" },
        },
        required: ["count", "species"],
      },
    },
    required: ["bear"],
  }),
);

describe("SchemaHost on LocalNet", () => {
  test(
    "the layout hash is empty or 32 bytes, and the creator sets it",
    TIMEOUT,
    async () => {
      const { client, creator, other } = await openHost();
      const stored = async () =>
        (await client.getState.global()).keys.schema_hash ?? NONE;
      const returned = async () =>
        (await client.call.get_schema_hash({ sender: creator })).returnValue;

      expect(await stored()).toEqual(NONE);
      expect(await returned()).toEqual(NONE);

      await expect(
        client.call.set_schema_hash({
          args: { hash: new Uint8Array(31) },
          sender: creator,
          note: note(),
        }),
      ).rejects.toThrow("schema_hash must be 32 bytes");
      await expect(
        client.call.set_schema_hash({
          args: { hash: new Uint8Array(33) },
          sender: creator,
          note: note(),
        }),
      ).rejects.toThrow("schema_hash must be 32 bytes");
      await expect(
        client.call.set_schema_hash({
          args: { hash: hashOf(1) },
          sender: other,
          note: note(),
        }),
      ).rejects.toThrow("only the creator can call this");
      expect(await stored()).toEqual(NONE);

      await client.call.set_schema_hash({
        args: { hash: hashOf(1) },
        sender: creator,
        note: note(),
      });
      expect(await stored()).toEqual(hashOf(1));
      expect(await returned()).toEqual(hashOf(1));

      await client.call.set_schema_hash({
        args: { hash: NONE },
        sender: creator,
        note: note(),
      });
      expect(await stored()).toEqual(NONE);
      expect(await returned()).toEqual(NONE);
    },
  );

  test(
    "a document of one chunk is read back, and its hash is taken once",
    TIMEOUT,
    async () => {
      const { algod, client, appId, creator, other } = await openHost();
      const hash = sha256(BEARS);
      const boxes = references(0, documentBox(hash));
      const set = (document: Uint8Array, sender = creator, of = hash) =>
        client.call.set_schema({
          args: { hash: of, document },
          boxes: references(0, documentBox(of)),
          sender,
          note: note(),
        });
      const encode = (text: string) => encoder.encode(text);

      // A host without a name takes no document, and neither does one of
      // the type `object`, which is the type that a host starts with.
      await expect(set(BEARS)).rejects.toThrow("contract_name is required");
      await expect(
        client.call.set_contract_name({
          args: { name: NONE },
          sender: creator,
          note: note(),
        }),
      ).rejects.toThrow("contract_name must not be empty");
      await expect(
        client.call.set_contract_name({
          args: { name: encode("bears") },
          sender: other,
          note: note(),
        }),
      ).rejects.toThrow("only the creator can call this");
      await client.call.set_contract_name({
        args: { name: encode("bears") },
        sender: creator,
        note: note(),
      });
      await expect(set(BEARS)).rejects.toThrow(
        "schema documents require contract_type",
      );
      await expect(
        client.call.set_contract_type({
          args: { contract_type: encode("list") },
          sender: creator,
          note: note(),
        }),
      ).rejects.toThrow("contract_type must be");
      await expect(
        client.call.set_contract_type({
          args: { contract_type: encode("schema") },
          sender: other,
          note: note(),
        }),
      ).rejects.toThrow("only the creator can call this");
      await client.call.set_contract_type({
        args: { contract_type: encode("schema") },
        sender: creator,
        note: note(),
      });
      const globals = (await client.getState.global()).keys;
      expect(globals.contract_name).toEqual(encode("bears"));
      expect(globals.contract_type).toEqual(encode("schema"));

      await expect(set(BEARS, other)).rejects.toThrow(
        "only the creator can call this",
      );
      await expect(set(NONE)).rejects.toThrow(
        "schema document must not be empty",
      );
      await expect(set(pattern(CHUNK + 1))).rejects.toThrow(
        "schema chunk is too large",
      );
      expect(await boxNames(algod, appId)).toEqual([]);

      await set(BEARS);
      expect(await readBox(algod, appId, documentBox(hash))).toEqual(BEARS);

      // The hash is taken: the same document is refused, and so is another.
      await expect(set(BEARS)).rejects.toThrow(
        "schema document already exists",
      );
      await expect(set(encode("{}"))).rejects.toThrow(
        "schema document already exists",
      );
      expect(await readBox(algod, appId, documentBox(hash))).toEqual(BEARS);

      // A chunk goes to a document that is there.
      await expect(
        client.call.append_schema({
          args: { hash: hashOf(9), chunk: encode(" ") },
          boxes: references(0, documentBox(hashOf(9))),
          sender: creator,
          note: note(),
        }),
      ).rejects.toThrow("schema document does not exist");
      await expect(
        client.call.append_schema({
          args: { hash, chunk: NONE },
          boxes,
          sender: creator,
          note: note(),
        }),
      ).rejects.toThrow("schema chunk must not be empty");
      await expect(
        client.call.append_schema({
          args: { hash, chunk: pattern(CHUNK + 1) },
          boxes,
          sender: creator,
          note: note(),
        }),
      ).rejects.toThrow("schema chunk is too large");
      await expect(
        client.call.append_schema({
          args: { hash, chunk: encode(" ") },
          boxes,
          sender: other,
          note: note(),
        }),
      ).rejects.toThrow("only the creator can call this");
      await client.call.append_schema({
        args: { hash, chunk: encode("\n") },
        boxes,
        sender: creator,
        note: note(),
      });
      expect(await readBox(algod, appId, documentBox(hash))).toEqual(
        encode(`${new TextDecoder().decode(BEARS)}\n`),
      );

      // Removing the document frees its box, and a second removal does nothing.
      await expect(
        client.call.remove_schema({
          args: { hash },
          boxes,
          sender: other,
          note: note(),
        }),
      ).rejects.toThrow("only the creator can call this");
      await client.call.remove_schema({
        args: { hash },
        boxes,
        sender: creator,
        note: note(),
      });
      expect(await boxNames(algod, appId)).toEqual([]);
      await client.call.remove_schema({
        args: { hash },
        boxes,
        sender: creator,
        note: note(),
      });
      expect(await boxNames(algod, appId)).toEqual([]);
    },
  );

  test(
    "a document of 32,768 bytes is read back, and takes no byte more",
    TIMEOUT,
    async () => {
      const { algod, client, appId, appAddress, creator, name } =
        await openHost();
      await name();
      const document = pattern(MAX_DOCUMENT, 3);
      const hash = sha256(document);
      const box = documentBox(hash);
      const before = (await algod.accountInformation(appAddress).do())
        .minBalance;

      const calls = await publish(algod, client, creator, hash, document);
      expect(calls).toBe(Math.ceil(MAX_DOCUMENT / CHUNK));
      const onChain = await readBox(algod, appId, box);
      expect(onChain?.length).toBe(MAX_DOCUMENT);
      expect(onChain).toEqual(document);
      expect(sha256(onChain!)).toEqual(hash);

      // The deposit of a box: 2,500 microAlgo, and 400 for each byte of its
      // name and of its value.
      const after = (await algod.accountInformation(appAddress).do())
        .minBalance;
      expect(after - before).toBe(
        2500n + 400n * BigInt(box.length + MAX_DOCUMENT),
      );

      // A box of this size takes sixteen references to touch, to read as
      // much as to write, and a call carries eight. So every call that
      // names the document now has a second call beside it in its group.
      const full = references(0, box, MAX_DOCUMENT);
      expect(full).toHaveLength(2 * REFERENCES_PER_CALL);
      const beside = (call: MethodParams<unknown>) =>
        exact(algod)
          .addMethodCall({ ...call, boxes: full.slice(0, REFERENCES_PER_CALL) })
          .addMethodCall(
            client.params.get_schema_hash({
              boxes: full.slice(REFERENCES_PER_CALL),
              sender: creator,
              note: note(),
            }),
          );
      const common = () => ({ sender: creator, note: note() });

      // One byte more is refused, and the hash stays taken.
      await expect(
        beside(
          client.params.append_schema({
            args: { hash, chunk: new Uint8Array(1) },
            ...common(),
          }),
        ).execute(algod),
      ).rejects.toThrow("schema document is too large");
      await expect(
        beside(
          client.params.set_schema({
            args: { hash, document: document.slice(0, CHUNK) },
            ...common(),
          }),
        ).execute(algod),
      ).rejects.toThrow("schema document already exists");
      expect(await readBox(algod, appId, box)).toEqual(document);

      // Removing it alone fails for the references, not for an assert.
      await expect(
        exact(algod)
          .addMethodCall(
            client.params.remove_schema({
              args: { hash },
              boxes: full.slice(0, REFERENCES_PER_CALL),
              ...common(),
            }),
          )
          .execute(algod),
      ).rejects.toThrow("read budget exceeded");
      await beside(
        client.params.remove_schema({ args: { hash }, ...common() }),
      ).execute(algod);
      expect(await boxNames(algod, appId)).toEqual([]);
      expect((await algod.accountInformation(appAddress).do()).minBalance).toBe(
        before,
      );
    },
  );

  test(
    "one call grows a document to 16,384 bytes, a group of two goes on",
    TIMEOUT,
    async () => {
      const { algod, client, appId, creator, name } = await openHost();
      await name();
      // Nine whole chunks are 16,200 bytes, 184 more are eight references
      // to the byte, and a last chunk goes past them.
      const LIMIT = REFERENCES_PER_CALL * BYTES_PER_REFERENCE;
      const document = pattern(LIMIT + CHUNK, 5);
      const parts = [
        ...chunks(document.slice(0, 9 * CHUNK)),
        document.slice(9 * CHUNK, LIMIT),
        document.slice(LIMIT),
      ];
      expect(parts.map((part) => part.length)).toEqual([
        ...Array.from({ length: 9 }, () => CHUNK),
        184,
        CHUNK,
      ]);
      const hash = sha256(document);
      const box = documentBox(hash);
      /** A chunk as a call with the references for a box of `size` bytes. */
      const append = (part: Uint8Array, size: number) =>
        client.params.append_schema({
          args: { hash, chunk: part },
          boxes: references(0, box, size),
          sender: creator,
          note: note(),
        });

      // A call at a time, each with the references that the box needs once
      // the chunk is in it.
      await exact(algod)
        .addMethodCall(
          client.params.set_schema({
            args: { hash, document: parts[0] },
            boxes: references(0, box, CHUNK),
            sender: creator,
            note: note(),
          }),
        )
        .execute(algod);
      let size = CHUNK;
      for (const part of parts.slice(1, 10)) {
        size += part.length;
        await exact(algod).addMethodCall(append(part, size)).execute(algod);
      }
      expect(size).toBe(LIMIT);
      expect(references(0, box, LIMIT)).toHaveLength(REFERENCES_PER_CALL);
      expect(await readBox(algod, appId, box)).toEqual(
        document.slice(0, LIMIT),
      );

      // One byte more is a ninth reference, and a call carries eight.
      await expect(
        exact(algod)
          .addMethodCall(append(new Uint8Array(1), LIMIT))
          .execute(algod),
      ).rejects.toThrow("write budget exceeded (16385 > 16384)");
      await expect(
        exact(algod).addMethodCall(append(parts[10], LIMIT)).execute(algod),
      ).rejects.toThrow("write budget exceeded");
      expect((await readBox(algod, appId, box))?.length).toBe(LIMIT);

      // A second call of the group brings the ninth.
      await exact(algod)
        .addMethodCall(append(parts[10], LIMIT))
        .addMethodCall(
          client.params.get_schema_hash({
            boxes: [{ appIndex: 0, name: NONE }],
            sender: creator,
            note: note(),
          }),
        )
        .execute(algod);
      expect(await readBox(algod, appId, box)).toEqual(document);
    },
  );

  test("a version tag is written once", TIMEOUT, async () => {
    const { algod, client, appId, creator, other } = await openHost();
    const set = (tag: string, hash: Uint8Array, sender = creator) =>
      client.call.set_version({
        args: { tag, hash },
        boxes: references(0, tagBox(tag)),
        sender,
        note: note(),
      });
    const get = async (tag: string) =>
      (
        await client.call.get_version({
          args: { tag },
          boxes: references(0, tagBox(tag)),
          sender: creator,
        })
      ).returnValue;
    const remove = (tag: string, sender = creator) =>
      client.call.remove_version({
        args: { tag },
        boxes: references(0, tagBox(tag)),
        sender,
        note: note(),
      });

    // A tag needs a host with a name. It does not need a type.
    await expect(set("v1.0.0", hashOf(2))).rejects.toThrow(
      "contract_name is required",
    );
    await client.call.set_contract_name({
      args: { name: encoder.encode("bears") },
      sender: creator,
      note: note(),
    });
    await expect(set("v1.0.0", hashOf(2), other)).rejects.toThrow(
      "only the creator can call this",
    );
    await expect(get("v1.0.0")).rejects.toThrow("version tag does not exist");

    await set("v1.0.0", hashOf(2));
    expect(await get("v1.0.0")).toEqual(hashOf(2));
    expect(await readBox(algod, appId, tagBox("v1.0.0"))).toEqual(hashOf(2));

    // Written once: another hash is refused, and so is the same hash.
    await expect(set("v1.0.0", hashOf(3))).rejects.toThrow(
      "version tag already exists",
    );
    await expect(set("v1.0.0", hashOf(2))).rejects.toThrow(
      "version tag already exists",
    );
    expect(await get("v1.0.0")).toEqual(hashOf(2));

    await expect(set("v2.0.0", new Uint8Array(16))).rejects.toThrow(
      "version hash must be 32 bytes",
    );
    await expect(set("v2.0.0", NONE)).rejects.toThrow(
      "version hash must be 32 bytes",
    );
    await expect(set("", hashOf(3))).rejects.toThrow(
      "version tag must not be empty",
    );
    // A tag of 63 bytes is refused by the contract, which checks the tag
    // before it touches the box. With the box listed the call does not get
    // that far: a box name ends at 64 bytes, and the network refuses the
    // reference.
    await expect(
      exact(algod)
        .addMethodCall(
          client.params.set_version({
            args: { tag: "v".repeat(63), hash: hashOf(3) },
            sender: creator,
            note: note(),
          }),
        )
        .execute(algod),
    ).rejects.toThrow("version tag is too long");
    await expect(set("v".repeat(63), hashOf(3))).rejects.toThrow(
      "Name too long, max len 64 bytes",
    );
    // 62 bytes is the longest tag: with `v_` its box name is 64 bytes.
    const longest = "v".repeat(62);
    await set(longest, hashOf(4));
    expect(tagBox(longest)).toHaveLength(64);
    expect(await get(longest)).toEqual(hashOf(4));
    expect(await boxNames(algod, appId)).toEqual(
      [tagBox("v1.0.0"), tagBox(longest)]
        .map((box) => Buffer.from(box).toString("hex"))
        .sort(),
    );

    // The creator removes a tag, and only the creator. A removed tag is
    // free again: what keeps a tag is that it is not removed.
    await expect(remove("v1.0.0", other)).rejects.toThrow(
      "only the creator can call this",
    );
    await remove("v1.0.0");
    await remove("v1.0.0");
    await remove(longest);
    expect(await boxNames(algod, appId)).toEqual([]);
    await expect(get("v1.0.0")).rejects.toThrow("version tag does not exist");
    await set("v1.0.0", hashOf(5));
    expect(await get("v1.0.0")).toEqual(hashOf(5));
  });

  test("the creator writes, grows and removes a field", TIMEOUT, async () => {
    const { algod, client, appId, creator, other } = await openHost();
    const boxes = references(0, fieldBox("bear"));
    const common = (sender = creator) => ({ boxes, sender, note: note() });
    const value = pattern(CHUNK, 1);
    const more = pattern(CHUNK, 2);

    // A field needs neither a name nor a type of the host.
    await expect(
      client.call.set_bytes({
        args: { path: "bear", value },
        ...common(other),
      }),
    ).rejects.toThrow("only the creator can call this");
    await expect(
      client.call.append_bytes({
        args: { path: "bear", value: more },
        ...common(),
      }),
    ).rejects.toThrow("the box does not exist");
    expect(await boxNames(algod, appId)).toEqual([]);

    await client.call.set_bytes({ args: { path: "bear", value }, ...common() });
    expect(await readBox(algod, appId, fieldBox("bear"))).toEqual(value);
    await expect(
      client.call.append_bytes({
        args: { path: "bear", value: more },
        ...common(other),
      }),
    ).rejects.toThrow("only the creator can call this");
    await client.call.append_bytes({
      args: { path: "bear", value: more },
      ...common(),
    });
    expect(await readBox(algod, appId, fieldBox("bear"))).toEqual(
      concat([value, more]),
    );

    // `set_bytes` replaces the field, whatever its length was.
    await client.call.set_bytes({
      args: { path: "bear", value: more.slice(0, 5) },
      ...common(),
    });
    expect(await readBox(algod, appId, fieldBox("bear"))).toEqual(
      more.slice(0, 5),
    );

    await expect(
      client.call.remove({ args: { path: "bear" }, ...common(other) }),
    ).rejects.toThrow("only the creator can call this");
    await client.call.remove({ args: { path: "bear" }, ...common() });
    expect(await boxNames(algod, appId)).toEqual([]);
    await client.call.remove({ args: { path: "bear" }, ...common() });
    expect(await boxNames(algod, appId)).toEqual([]);
  });

  test("the creator turns foreign box reads on and off", TIMEOUT, async () => {
    const { algod, client, appId, creator, other } = await openHost();
    const flag = async () =>
      (await algod.getApplicationByID(appId).do()).params?.foreignBoxReads ??
      false;
    const turn = (enabled: boolean, sender = creator) =>
      client.call.set_foreign_reads({
        args: { enabled },
        sender,
        note: note(),
      });

    expect(await flag()).toBe(false);
    await expect(turn(true, other)).rejects.toThrow(
      "only the creator can call this",
    );
    expect(await flag()).toBe(false);
    await turn(true);
    expect(await flag()).toBe(true);
    await turn(true);
    expect(await flag()).toBe(true);
    await expect(turn(false, other)).rejects.toThrow(
      "only the creator can call this",
    );
    await turn(false);
    expect(await flag()).toBe(false);
  });
});
