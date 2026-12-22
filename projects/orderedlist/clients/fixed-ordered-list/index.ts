/**
 * The typed client of the FixedOrderedList contract, generated from its
 * ARC-56 file, and the ARC-56 file itself as `APP_SPEC`.
 *
 * @example
 * ```typescript
 * import { APP_SPEC, FixedOrderedListClient } from "ordered-list/fixed-client";
 *
 * const { appId } = await FixedOrderedListClient.bareCreate({
 *   arc56: APP_SPEC,
 *   algod,
 *   sender: deployer,
 * });
 * const client = new FixedOrderedListClient({ appId, algod });
 * await client.call.create({
 *   args: { name: "bears", record_size: 16n, id_width: 4n, record_type: "byte[]" },
 *   sender: deployer,
 * });
 * ```
 */
export * from "./client.js";
