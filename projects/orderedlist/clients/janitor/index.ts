/**
 * The typed client of the OrderedListJanitor contract, generated from its
 * ARC-56 file, and the ARC-56 file itself as `APP_SPEC`.
 *
 * @example
 * ```typescript
 * import { OrderedListJanitorClient } from "ordered-list/janitor";
 *
 * const { appClient: janitor } = await OrderedListJanitorClient.create.bare({
 *   algod,
 *   sender: creator,
 * });
 * await janitor.call.compact_order({
 *   args: { app: listAppId, name: "bears", from_page: 0n, max_pages: 4n },
 *   sender: creator,
 * });
 * ```
 */
export * from "./client.js";
