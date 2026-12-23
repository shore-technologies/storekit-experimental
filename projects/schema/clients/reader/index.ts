/**
 * The typed client of the BearReader contract, generated from its ARC-56
 * file, and the ARC-56 file itself as `APP_SPEC`.
 *
 * @example
 * ```typescript
 * import { BearReaderClient } from "schema/reader";
 *
 * const { appClient: reader } = await BearReaderClient.create.bare({
 *   algod,
 *   sender: deployer,
 * });
 * const { returnValue } = await reader.call.count({
 *   args: { storeApp, expectedHash, path: "bear" },
 *   sender: deployer,
 * });
 * ```
 */
export * from "./client.js";
