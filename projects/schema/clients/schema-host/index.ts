/**
 * The typed client of the SchemaHost contract, generated from its ARC-56
 * file, and the ARC-56 file itself as `APP_SPEC`.
 *
 * @example
 * ```typescript
 * import { SchemaHostClient } from "schema/client";
 *
 * const { appClient: client } = await SchemaHostClient.create.bare({
 *   algod,
 *   sender: deployer,
 * });
 * await client.call.set_contract_name({
 *   args: { name: new TextEncoder().encode("bears") },
 *   sender: deployer,
 * });
 * await client.call.set_schema_hash({ args: { hash }, sender: deployer });
 * ```
 */
export * from "./client.js";
