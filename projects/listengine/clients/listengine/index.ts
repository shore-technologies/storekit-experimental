/**
 * The typed client of the ListEngine contract, generated from its ARC-56
 * file, and the ARC-56 file itself as `APP_SPEC`.
 *
 * @example
 * ```typescript
 * import { ListEngineClient } from "list-engine/client";
 *
 * const { appClient: client } = await ListEngineClient.create.bare({
 *   algod,
 *   sender: deployer,
 * });
 * await client.call.create({
 *   args: {
 *     name: "s_scores",
 *     item_size: 16n,
 *     record_size: 0n,
 *     record_type: "(uint64,uint64)",
 *   },
 *   sender: deployer,
 * });
 * await client.call.insert({
 *   args: {
 *     name: "s_scores",
 *     page: 0n,
 *     fresh: true,
 *     offset: 0n,
 *     items: records,
 *     records: new Uint8Array(),
 *   },
 *   sender: deployer,
 * });
 * ```
 */
export * from "./client.js";
