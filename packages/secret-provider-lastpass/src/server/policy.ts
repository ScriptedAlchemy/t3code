import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { LastPassProfile } from "../shared/definition.ts";

export const LASTPASS_HOST_POLICY_ENV = "T3CODE_LASTPASS_HOST_POLICY";
const isProfile = Schema.is(LastPassProfile);

const AbsolutePath = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.isPattern(/^\/[^\x00\r\n]+$(?![\s\S])/),
);

const CliVersion = Schema.String.check(
  Schema.isPattern(/^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$(?![\s\S])/),
  Schema.makeFilter((value: string) => {
    const [major = 0, minor = 0, patch = 0] = value.split(".").map(Number);
    return major > 1 || (major === 1 && (minor > 6 || (minor === 6 && patch >= 2)));
  }),
);

export const LastPassHostPolicy = Schema.Struct({
  binary: AbsolutePath,
  version: CliVersion,
  profiles: Schema.Record(Schema.String, AbsolutePath).check(
    Schema.makeFilter((profiles: Readonly<Record<string, string>>) => {
      const names = Object.keys(profiles);
      return names.length <= 64 && names.every(isProfile);
    }),
  ),
});
export type LastPassHostPolicy = typeof LastPassHostPolicy.Type;

const decodePolicy = Schema.decodeUnknownOption(Schema.fromJsonString(LastPassHostPolicy));

export function decodeLastPassHostPolicy(
  value: string | undefined,
): LastPassHostPolicy | undefined {
  if (value === undefined || value.length > 64 * 1024) return undefined;
  const decoded = decodePolicy(value);
  if (Option.isNone(decoded)) return undefined;
  return Object.freeze({
    ...decoded.value,
    profiles: Object.freeze({ ...decoded.value.profiles }),
  });
}
