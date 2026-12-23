import { FeatureSha256 } from "@t3tools/plugin-api/feature-installation";
import { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const CompanionCatalog = Schema.Array(
  Schema.Struct({
    title: Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(120)),
    manifestSha256: FeatureSha256,
    source: Schema.String.check(
      Schema.isTrimmed(),
      Schema.isMaxLength(2048),
      Schema.makeFilter((source) => {
        const url = URL.parse(source);
        return (
          url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
        );
      }),
    ),
  }),
).check(
  Schema.isMaxLength(128),
  Schema.makeFilter(
    (rows) => new Set(rows.map(({ manifestSha256 }) => manifestSha256)).size === rows.length,
  ),
);
const decodeCatalog = Schema.decodeUnknownEffect(Schema.fromJsonString(CompanionCatalog), {
  onExcessProperty: "error",
});

/** Reads the companions that `T3CODE_FEATURE_COMPANION_CATALOG` approves on this host. */
export const readCompanionCatalog = (value: string | undefined) =>
  value === undefined
    ? Effect.succeed([])
    : decodeCatalog(value).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderInstallationError({
              problem: "Cannot read the host's feature companion catalog.",
              cause,
            }),
        ),
      );
