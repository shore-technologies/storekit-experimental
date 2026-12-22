/**
 * The typed client of the PackedList contract, generated from its ARC-56
 * file, and the ARC-56 file itself as `APP_SPEC`.
 *
 * @example
 * ```typescript
 * import { PackedListClient } from "packed-list/client";
 *
 * const { appClient: client } = await PackedListClient.create.bare({
 *   algod,
 *   sender: deployer,
 * });
 * await client.call.create({
 *   args: {
 *     name: "scores",
 *     max_box_size: 2048n,
 *     value_size: 8n,
 *     value_schema: "uint64",
 *   },
 *   sender: deployer,
 * });
 * ```
 */
export * from "./client.js";
