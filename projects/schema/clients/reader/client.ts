/* eslint-disable */
import algosdk from "algosdk";
import {
  ARC56AppClient,
  type AppClientMethodParams,
  type BareCreateParams,
  type BareExecutionResult,
  type CreateMethodParams,
  type MethodExecutionResult,
  type SimulateMethodParams,
  type MethodSimulationResult,
} from "@algosdk/app-client";
import {
  type MethodParams,
  type PaymentParams,
  type ARC56Contract,
} from "@algosdk/transaction-composer";

type TypedMethodParams<TArgs = undefined> = Omit<
  AppClientMethodParams,
  "method" | "methodArgs"
> &
  (TArgs extends undefined ? { args?: undefined } : { args: TArgs });
type TypedCreateMethodParams<TArgs = undefined> = Omit<
  CreateMethodParams,
  "method" | "methodArgs"
> &
  (TArgs extends undefined ? { args?: undefined } : { args: TArgs });
type TypedSimulateMethodParams<TArgs = undefined> = Omit<
  SimulateMethodParams,
  "method" | "methodArgs"
> &
  (TArgs extends undefined ? { args?: undefined } : { args: TArgs });
type TypedBareCreateParams = Omit<
  BareCreateParams,
  "arc56" | "algod" | "getSuggestedParams" | "templateVariables"
>;

export const ARC56_JSON =
  '{"name":"BearReader","structs":{},"methods":[{"name":"count","args":[{"type":"uint64","name":"storeApp"},{"type":"byte[32]","name":"expectedHash"},{"type":"string","name":"path"}],"returns":{"type":"uint64"},"actions":{"create":[],"call":["NoOp"]},"readonly":true,"events":[],"recommendations":{}},{"name":"range","args":[{"type":"uint64","name":"storeApp"},{"type":"byte[32]","name":"expectedHash"},{"type":"string","name":"path"},{"type":"uint64","name":"start"},{"type":"uint64","name":"length"}],"returns":{"type":"byte[]"},"actions":{"create":[],"call":["NoOp"]},"readonly":true,"desc":"The `length` bytes at `start` of the field `path` of another app, after\\nthe same check of its layout hash. `count` takes the whole box onto the\\nstack, which ends at 4,096 bytes; this reads a part of a box of any\\nsize, and the caller decodes what it asked for.\\n\\nA call returns at most 1,018 bytes: the return value is a log, and the\\nlogs of a call end at 1,024 bytes.","events":[],"recommendations":{}}],"arcs":[22,28],"desc":"Example consumer proving a schema-pinned foreign Crate box read.","networks":{},"state":{"schema":{"global":{"ints":0,"bytes":0},"local":{"ints":0,"bytes":0}},"keys":{"global":{},"local":{},"box":{}},"maps":{"global":{},"local":{},"box":{}}},"bareActions":{"create":["NoOp"],"call":[]},"sourceInfo":{"approval":{"sourceInfo":[{"pc":[129],"errorMessage":"bear box does not exist"},{"pc":[95,148,191],"errorMessage":"invalid array length header"},{"pc":[153],"errorMessage":"invalid number of bytes for Bear"},{"pc":[103,199],"errorMessage":"invalid number of bytes for arc4.dynamic_array<arc4.uint8>"},{"pc":[89,185],"errorMessage":"invalid number of bytes for arc4.static_array<arc4.uint8, 32>"},{"pc":[77,173,211,222],"errorMessage":"invalid number of bytes for arc4.uint64"},{"pc":[140],"errorMessage":"invalid tail pointer at index 1 of (uint64,(len+utf8[]))"},{"pc":[135],"errorMessage":"invalid tuple encoding"},{"pc":[123,241],"errorMessage":"schema hash mismatch"}],"pcOffsetMethod":"none"},"clear":{"sourceInfo":[],"pcOffsetMethod":"none"}},"source":{"approval":"I3ByYWdtYSB2ZXJzaW9uIDEzCiNwcmFnbWEgdHlwZXRyYWNrIGZhbHNlCiNwcmFnbWEgYXV0b3NhbHQgZmFsc2UKCi8vIEBhbGdvcmFuZGZvdW5kYXRpb24vYWxnb3JhbmQtdHlwZXNjcmlwdC9hcmM0L2luZGV4LmQudHM6OkNvbnRyYWN0LmFwcHJvdmFsUHJvZ3JhbSgpIC0+IHVpbnQ2NDoKbWFpbjoKICAgIGludGNibG9jayA4IDAgMSAzMgogICAgYnl0ZWNibG9jayAic2NoZW1hX2hhc2giICJvXyIgMHgxNTFmN2M3NQogICAgLy8gc3JjL3JlYWRlci5hbGdvLnRzOjI1CiAgICAvLyBleHBvcnQgY2xhc3MgQmVhclJlYWRlciBleHRlbmRzIENvbnRyYWN0IHsKICAgIHR4biBOdW1BcHBBcmdzCiAgICBieiBtYWluX19fYWxnb3RzX18uZGVmYXVsdENyZWF0ZUA5CiAgICB0eG4gT25Db21wbGV0aW9uCiAgICAhCiAgICBhc3NlcnQKICAgIHR4biBBcHBsaWNhdGlvbklECiAgICBhc3NlcnQKICAgIHB1c2hieXRlc3MgMHg2YWI5Zjg4MCAweDlkOTUzMTM3IC8vIG1ldGhvZCAiY291bnQodWludDY0LGJ5dGVbMzJdLHN0cmluZyl1aW50NjQiLCBtZXRob2QgInJhbmdlKHVpbnQ2NCxieXRlWzMyXSxzdHJpbmcsdWludDY0LHVpbnQ2NClieXRlW10iCiAgICB0eG5hIEFwcGxpY2F0aW9uQXJncyAwCiAgICBtYXRjaCBjb3VudCByYW5nZQogICAgZXJyCgptYWluX19fYWxnb3RzX18uZGVmYXVsdENyZWF0ZUA5OgogICAgLy8gc3JjL3JlYWRlci5hbGdvLnRzOjI1CiAgICAvLyBleHBvcnQgY2xhc3MgQmVhclJlYWRlciBleHRlbmRzIENvbnRyYWN0IHsKICAgIHR4biBPbkNvbXBsZXRpb24KICAgICEKICAgIHR4biBBcHBsaWNhdGlvbklECiAgICAhCiAgICAmJgogICAgcmV0dXJuCgoKLy8gc3JjL3JlYWRlci5hbGdvLnRzOjpCZWFyUmVhZGVyLmNvdW50W3JvdXRpbmddKCkgLT4gdm9pZDoKY291bnQ6CiAgICAvLyBzcmMvcmVhZGVyLmFsZ28udHM6MjYKICAgIC8vIEBhYmltZXRob2QoeyByZWFkb25seTogdHJ1ZSB9KQogICAgdHhuYSBBcHBsaWNhdGlvbkFyZ3MgMQogICAgZHVwCiAgICBsZW4KICAgIGludGNfMCAvLyA4CiAgICA9PQogICAgYXNzZXJ0IC8vIGludmFsaWQgbnVtYmVyIG9mIGJ5dGVzIGZvciBhcmM0LnVpbnQ2NAogICAgYnRvaQogICAgZHVwCiAgICB0eG5hIEFwcGxpY2F0aW9uQXJncyAyCiAgICBkdXAKICAgIGNvdmVyIDMKICAgIGxlbgogICAgaW50Y18zIC8vIDMyCiAgICA9PQogICAgYXNzZXJ0IC8vIGludmFsaWQgbnVtYmVyIG9mIGJ5dGVzIGZvciBhcmM0LnN0YXRpY19hcnJheTxhcmM0LnVpbnQ4LCAzMj4KICAgIHR4bmEgQXBwbGljYXRpb25BcmdzIDMKICAgIGR1cAogICAgaW50Y18xIC8vIDAKICAgIGV4dHJhY3RfdWludDE2IC8vIG9uIGVycm9yOiBpbnZhbGlkIGFycmF5IGxlbmd0aCBoZWFkZXIKICAgIHB1c2hpbnQgMgogICAgKwogICAgZGlnIDEKICAgIGxlbgogICAgPT0KICAgIGFzc2VydCAvLyBpbnZhbGlkIG51bWJlciBvZiBieXRlcyBmb3IgYXJjNC5keW5hbWljX2FycmF5PGFyYzQudWludDg+CiAgICBleHRyYWN0IDIgMAogICAgc3dhcAogICAgLy8gc3JjL3JlYWRlci5hbGdvLnRzOjMwCiAgICAvLyBCeXRlcygic2NoZW1hX2hhc2giKSwKICAgIGJ5dGVjXzAgLy8gInNjaGVtYV9oYXNoIgogICAgLy8gc3JjL3JlYWRlci5hbGdvLnRzOjI4LTMxCiAgICAvLyBjb25zdCBbc3RvcmVkSGFzaCwgaGFzU2NoZW1hSGFzaF0gPSBvcC5BcHBHbG9iYWwuZ2V0RXhCeXRlcygKICAgIC8vICAgc3RvcmVBcHAsCiAgICAvLyAgIEJ5dGVzKCJzY2hlbWFfaGFzaCIpLAogICAgLy8gKTsKICAgIGFwcF9nbG9iYWxfZ2V0X2V4CiAgICBzd2FwCiAgICBjb3ZlciAzCiAgICAvLyBzcmMvcmVhZGVyLmFsZ28udHM6MzMKICAgIC8vIGhhc1NjaGVtYUhhc2ggJiYgc3RvcmVkSGFzaCA9PT0gZXhwZWN0ZWRIYXNoLAogICAgYnogY291bnRfYm9vbF9mYWxzZUA0CiAgICBkaWcgMgogICAgZGlnIDQKICAgID09CiAgICBieiBjb3VudF9ib29sX2ZhbHNlQDQKICAgIGludGNfMiAvLyAxCgpjb3VudF9ib29sX21lcmdlQDU6CiAgICAvLyBzcmMvcmVhZGVyLmFsZ28udHM6MzItMzUKICAgIC8vIGFzc2VydCgKICAgIC8vICAgaGFzU2NoZW1hSGFzaCAmJiBzdG9yZWRIYXNoID09PSBleHBlY3RlZEhhc2gsCiAgICAvLyAgICJzY2hlbWEgaGFzaCBtaXNtYXRjaCIsCiAgICAvLyApOwogICAgYXNzZXJ0IC8vIHNjaGVtYSBoYXNoIG1pc21hdGNoCiAgICAvLyBzcmMvcmVhZGVyLmFsZ28udHM6MzcKICAgIC8vIGNvbnN0IFtlbmNvZGVkQmVhciwgZXhpc3RzXSA9IG9wLkFwcEJveC5nZXQoc3RvcmVBcHAsIEJ5dGVzKGBvXyR7cGF0aH1gKSk7CiAgICBieXRlY18xIC8vICJvXyIKICAgIHN3YXAKICAgIGNvbmNhdAogICAgYXBwX2JveF9nZXQKICAgIC8vIHNyYy9yZWFkZXIuYWxnby50czozOAogICAgLy8gYXNzZXJ0KGV4aXN0cywgImJlYXIgYm94IGRvZXMgbm90IGV4aXN0Iik7CiAgICBhc3NlcnQgLy8gYmVhciBib3ggZG9lcyBub3QgZXhpc3QKICAgIC8vIHNyYy9yZWFkZXIuYWxnby50czozOS00MAogICAgLy8gcmV0dXJuIGFyYzQKICAgIC8vICAgLmNvbnZlcnRCeXRlczxCZWFyPihlbmNvZGVkQmVhciwgeyBzdHJhdGVneTogInZhbGlkYXRlIiB9KQogICAgZHVwCiAgICBsZW4KICAgIGRpZyAxCiAgICBpbnRjXzAgLy8gOAogICAgZXh0cmFjdF91aW50MTYgLy8gb24gZXJyb3I6IGludmFsaWQgdHVwbGUgZW5jb2RpbmcKICAgIGR1cAogICAgcHVzaGludCAxMAogICAgPT0KICAgIGFzc2VydCAvLyBpbnZhbGlkIHRhaWwgcG9pbnRlciBhdCBpbmRleCAxIG9mICh1aW50NjQsKGxlbit1dGY4W10pKQogICAgZGlnIDIKICAgIHN3YXAKICAgIGRpZyAyCiAgICBzdWJzdHJpbmczCiAgICBpbnRjXzEgLy8gMAogICAgZXh0cmFjdF91aW50MTYgLy8gb24gZXJyb3I6IGludmFsaWQgYXJyYXkgbGVuZ3RoIGhlYWRlcgogICAgcHVzaGludCAxMgogICAgKwogICAgPT0KICAgIGFzc2VydCAvLyBpbnZhbGlkIG51bWJlciBvZiBieXRlcyBmb3IgQmVhcgogICAgLy8gc3JjL3JlYWRlci5hbGdvLnRzOjM5LTQxCiAgICAvLyByZXR1cm4gYXJjNAogICAgLy8gICAuY29udmVydEJ5dGVzPEJlYXI+KGVuY29kZWRCZWFyLCB7IHN0cmF0ZWd5OiAidmFsaWRhdGUiIH0pCiAgICAvLyAgIC5jb3VudC5hc1VpbnQ2NCgpOwogICAgZXh0cmFjdCAwIDgKICAgIC8vIHNyYy9yZWFkZXIuYWxnby50czoyNgogICAgLy8gQGFiaW1ldGhvZCh7IHJlYWRvbmx5OiB0cnVlIH0pCiAgICBieXRlY18yIC8vIDB4MTUxZjdjNzUKICAgIHN3YXAKICAgIGNvbmNhdAogICAgbG9nCiAgICBpbnRjXzIgLy8gMQogICAgcmV0dXJuCgpjb3VudF9ib29sX2ZhbHNlQDQ6CiAgICBpbnRjXzEgLy8gMAogICAgYiBjb3VudF9ib29sX21lcmdlQDUKCgovLyBzcmMvcmVhZGVyLmFsZ28udHM6OkJlYXJSZWFkZXIucmFuZ2Vbcm91dGluZ10oKSAtPiB2b2lkOgpyYW5nZToKICAgIC8vIHNyYy9yZWFkZXIuYWxnby50czo1MwogICAgLy8gQGFiaW1ldGhvZCh7IHJlYWRvbmx5OiB0cnVlIH0pCiAgICB0eG5hIEFwcGxpY2F0aW9uQXJncyAxCiAgICBkdXAKICAgIGxlbgogICAgaW50Y18wIC8vIDgKICAgID09CiAgICBhc3NlcnQgLy8gaW52YWxpZCBudW1iZXIgb2YgYnl0ZXMgZm9yIGFyYzQudWludDY0CiAgICBidG9pCiAgICBkdXAKICAgIHR4bmEgQXBwbGljYXRpb25BcmdzIDIKICAgIGR1cAogICAgY292ZXIgMwogICAgbGVuCiAgICBpbnRjXzMgLy8gMzIKICAgID09CiAgICBhc3NlcnQgLy8gaW52YWxpZCBudW1iZXIgb2YgYnl0ZXMgZm9yIGFyYzQuc3RhdGljX2FycmF5PGFyYzQudWludDgsIDMyPgogICAgdHhuYSBBcHBsaWNhdGlvbkFyZ3MgMwogICAgZHVwCiAgICBpbnRjXzEgLy8gMAogICAgZXh0cmFjdF91aW50MTYgLy8gb24gZXJyb3I6IGludmFsaWQgYXJyYXkgbGVuZ3RoIGhlYWRlcgogICAgcHVzaGludCAyCiAgICArCiAgICBkaWcgMQogICAgbGVuCiAgICA9PQogICAgYXNzZXJ0IC8vIGludmFsaWQgbnVtYmVyIG9mIGJ5dGVzIGZvciBhcmM0LmR5bmFtaWNfYXJyYXk8YXJjNC51aW50OD4KICAgIGV4dHJhY3QgMiAwCiAgICBzd2FwCiAgICB0eG5hIEFwcGxpY2F0aW9uQXJncyA0CiAgICBkdXAKICAgIGxlbgogICAgaW50Y18wIC8vIDgKICAgID09CiAgICBhc3NlcnQgLy8gaW52YWxpZCBudW1iZXIgb2YgYnl0ZXMgZm9yIGFyYzQudWludDY0CiAgICBidG9pCiAgICBjb3ZlciAyCiAgICB0eG5hIEFwcGxpY2F0aW9uQXJncyA1CiAgICBkdXAKICAgIGxlbgogICAgaW50Y18wIC8vIDgKICAgID09CiAgICBhc3NlcnQgLy8gaW52YWxpZCBudW1iZXIgb2YgYnl0ZXMgZm9yIGFyYzQudWludDY0CiAgICBidG9pCiAgICBjb3ZlciAyCiAgICAvLyBzcmMvcmVhZGVyLmFsZ28udHM6NjMKICAgIC8vIEJ5dGVzKCJzY2hlbWFfaGFzaCIpLAogICAgYnl0ZWNfMCAvLyAic2NoZW1hX2hhc2giCiAgICAvLyBzcmMvcmVhZGVyLmFsZ28udHM6NjEtNjQKICAgIC8vIGNvbnN0IFtzdG9yZWRIYXNoLCBoYXNTY2hlbWFIYXNoXSA9IG9wLkFwcEdsb2JhbC5nZXRFeEJ5dGVzKAogICAgLy8gICBzdG9yZUFwcCwKICAgIC8vICAgQnl0ZXMoInNjaGVtYV9oYXNoIiksCiAgICAvLyApOwogICAgYXBwX2dsb2JhbF9nZXRfZXgKICAgIHN3YXAKICAgIGNvdmVyIDUKICAgIC8vIHNyYy9yZWFkZXIuYWxnby50czo2NgogICAgLy8gaGFzU2NoZW1hSGFzaCAmJiBzdG9yZWRIYXNoID09PSBleHBlY3RlZEhhc2gsCiAgICBieiByYW5nZV9ib29sX2ZhbHNlQDQKICAgIGRpZyA0CiAgICBkaWcgNgogICAgPT0KICAgIGJ6IHJhbmdlX2Jvb2xfZmFsc2VANAogICAgaW50Y18yIC8vIDEKCnJhbmdlX2Jvb2xfbWVyZ2VANToKICAgIC8vIHNyYy9yZWFkZXIuYWxnby50czo2NS02OAogICAgLy8gYXNzZXJ0KAogICAgLy8gICBoYXNTY2hlbWFIYXNoICYmIHN0b3JlZEhhc2ggPT09IGV4cGVjdGVkSGFzaCwKICAgIC8vICAgInNjaGVtYSBoYXNoIG1pc21hdGNoIiwKICAgIC8vICk7CiAgICBhc3NlcnQgLy8gc2NoZW1hIGhhc2ggbWlzbWF0Y2gKICAgIC8vIHNyYy9yZWFkZXIuYWxnby50czo3MAogICAgLy8gcmV0dXJuIG9wLkFwcEJveC5leHRyYWN0KHN0b3JlQXBwLCBCeXRlcyhgb18ke3BhdGh9YCksIHN0YXJ0LCBsZW5ndGgpOwogICAgYnl0ZWNfMSAvLyAib18iCiAgICBzd2FwCiAgICBjb25jYXQKICAgIHVuY292ZXIgMwogICAgc3dhcAogICAgdW5jb3ZlciAzCiAgICB1bmNvdmVyIDMKICAgIGFwcF9ib3hfZXh0cmFjdAogICAgLy8gc3JjL3JlYWRlci5hbGdvLnRzOjUzCiAgICAvLyBAYWJpbWV0aG9kKHsgcmVhZG9ubHk6IHRydWUgfSkKICAgIGR1cAogICAgbGVuCiAgICBpdG9iCiAgICBleHRyYWN0IDYgMgogICAgc3dhcAogICAgY29uY2F0CiAgICBieXRlY18yIC8vIDB4MTUxZjdjNzUKICAgIHN3YXAKICAgIGNvbmNhdAogICAgbG9nCiAgICBpbnRjXzIgLy8gMQogICAgcmV0dXJuCgpyYW5nZV9ib29sX2ZhbHNlQDQ6CiAgICBpbnRjXzEgLy8gMAogICAgYiByYW5nZV9ib29sX21lcmdlQDUK","clear":"I3ByYWdtYSB2ZXJzaW9uIDEzCiNwcmFnbWEgdHlwZXRyYWNrIGZhbHNlCiNwcmFnbWEgYXV0b3NhbHQgZmFsc2UKCi8vIEBhbGdvcmFuZGZvdW5kYXRpb24vYWxnb3JhbmQtdHlwZXNjcmlwdC9iYXNlLWNvbnRyYWN0LmQudHM6OkJhc2VDb250cmFjdC5jbGVhclN0YXRlUHJvZ3JhbSgpIC0+IHVpbnQ2NDoKbWFpbjoKICAgIHB1c2hpbnQgMQogICAgcmV0dXJuCg=="},"byteCode":{"approval":"DSAECAABICYDC3NjaGVtYV9oYXNoAm9fBBUffHUxG0E6MRkURDEYRIICBGq5+IAEnZUxNzYaAI4CAAkAaQAxGRQxGBQQQzYaAUkVIhJEF0k2GgJJTgMVJRJENhoDSSNZgQIISwEVEkRXAgBMKGVMTgNBYEsCSwQSQVIkRClMUNQGREkVSwEiWUmBChJESwJMSwJSI1mBDAgSRFcACCpMULAkQyNCUTYaAUkVIhJEF0k2GgJJTgMVJRJENhoDSSNZgQIISwEVEkRXAgBMNhoESRUiEkQXTgI2GgVJFSISRBdOAihlTE4FQUZLBEsGEkE4JEQpTFBPA0xPA08D1AJJFRZXBgJMUCpMULAkQyNCNw==","clear":"DYEBQw=="},"compilerInfo":{"compiler":"puya","compilerVersion":{"major":5,"minor":10,"patch":1}},"events":[],"templateVariables":{}}';

/** The ARC56 contract this client was generated from */
export const APP_SPEC = JSON.parse(ARC56_JSON) as ARC56Contract;

// Aliases for non-encoded ABI values
type uint64 = bigint;

export type BearReaderReturnTypes = {
  count: uint64;
  range: Uint8Array;
};

export class BearReaderClient extends ARC56AppClient {
  constructor(p: {
    appId: bigint | number;
    algod: algosdk.Algodv2;
    getSuggestedParams?: () => Promise<algosdk.SuggestedParams>;
    arc56?: ARC56Contract;
  }) {
    super({ arc56: APP_SPEC, ...p });
  }

  params = {
    count: (
      methodParams: TypedMethodParams<{
        storeApp: uint64;
        expectedHash: Uint8Array;
        path: string;
      }>,
    ): MethodParams<BearReaderReturnTypes["count"]> => {
      return this.getParams<BearReaderReturnTypes["count"]>({
        method: "count",
        ...methodParams,
        methodArgs: [
          methodParams.args.storeApp,
          methodParams.args.expectedHash,
          methodParams.args.path,
        ],
      });
    },
    range: (
      methodParams: TypedMethodParams<{
        storeApp: uint64;
        expectedHash: Uint8Array;
        path: string;
        start: uint64;
        length: uint64;
      }>,
    ): MethodParams<BearReaderReturnTypes["range"]> => {
      return this.getParams<BearReaderReturnTypes["range"]>({
        method: "range",
        ...methodParams,
        methodArgs: [
          methodParams.args.storeApp,
          methodParams.args.expectedHash,
          methodParams.args.path,
          methodParams.args.start,
          methodParams.args.length,
        ],
      });
    },
  };

  call = {
    count: async (
      methodParams: TypedSimulateMethodParams<{
        storeApp: uint64;
        expectedHash: Uint8Array;
        path: string;
      }>,
    ): Promise<{
      result: MethodSimulationResult;
      returnValue: BearReaderReturnTypes["count"];
    }> => {
      return this.simulateMethodCall({
        method: "count",
        ...methodParams,
        methodArgs: [
          methodParams.args.storeApp,
          methodParams.args.expectedHash,
          methodParams.args.path,
        ],
        onComplete: algosdk.OnApplicationComplete.NoOpOC,
      });
    },
    range: async (
      methodParams: TypedSimulateMethodParams<{
        storeApp: uint64;
        expectedHash: Uint8Array;
        path: string;
        start: uint64;
        length: uint64;
      }>,
    ): Promise<{
      result: MethodSimulationResult;
      returnValue: BearReaderReturnTypes["range"];
    }> => {
      return this.simulateMethodCall({
        method: "range",
        ...methodParams,
        methodArgs: [
          methodParams.args.storeApp,
          methodParams.args.expectedHash,
          methodParams.args.path,
          methodParams.args.start,
          methodParams.args.length,
        ],
        onComplete: algosdk.OnApplicationComplete.NoOpOC,
      });
    },
  };

  static create = {
    bare: async (
      params: {
        algod: algosdk.Algodv2;
        getSuggestedParams?: () => Promise<algosdk.SuggestedParams>;
      } & TypedBareCreateParams & {
          templateVariables?: Record<
            string,
            string | bigint | number | Uint8Array
          >;
        },
    ): Promise<{
      appClient: BearReaderClient;
      result: BareExecutionResult;
      appId: bigint;
      appAddress: algosdk.Address;
    }> => {
      const { appId, appAddress, result } = await ARC56AppClient.bareCreate({
        arc56: APP_SPEC,
        ...params,
      });
      return {
        appClient: new BearReaderClient({
          appId,
          algod: params.algod,
          getSuggestedParams: params.getSuggestedParams,
        }),
        appId,
        appAddress,
        result,
      };
    },
  };

  decodeReturnValue = {
    count: (rawValue: Uint8Array): BearReaderReturnTypes["count"] => {
      return this.decodeMethodReturnValue("count", rawValue);
    },
    range: (rawValue: Uint8Array): BearReaderReturnTypes["range"] => {
      return this.decodeMethodReturnValue("range", rawValue);
    },
  };
}

export default BearReaderClient;
