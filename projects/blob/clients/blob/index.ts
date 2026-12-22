/**
 * The typed client of the Blob contract, generated from its ARC-56 file,
 * and the ARC-56 file itself as `APP_SPEC`.
 *
 * @example
 * ```typescript
 * import { BlobClient } from "blob/client";
 *
 * const { appClient: client } = await BlobClient.create.bare({
 *   algod,
 *   sender: deployer,
 * });
 * await client.call.create({
 *   args: { name: "logo", chunk_size: 2048n },
 *   sender: deployer,
 * });
 * await client.call.append({ args: { name: "logo", data }, sender: deployer });
 * ```
 */
export * from "./client.js";
