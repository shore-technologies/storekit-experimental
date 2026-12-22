/**
 * The typed client of the OrderedList contract, generated from its ARC-56
 * file, and the ARC-56 file itself as `APP_SPEC`.
 *
 * @example
 * ```typescript
 * import { APP_SPEC, OrderedListClient } from "ordered-list/client";
 *
 * const { appId } = await OrderedListClient.bareCreate({
 *   arc56: APP_SPEC,
 *   algod,
 *   sender: deployer,
 * });
 * const client = new OrderedListClient({ appId, algod });
 * await client.call.create({
 *   args: { name: "bears", size_hint: 64n, id_width: 4n, record_type: "byte[]" },
 *   sender: deployer,
 * });
 * ```
 */
export * from "./client.js";
